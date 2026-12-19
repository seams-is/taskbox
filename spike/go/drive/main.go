// Spike (not for merge): the measuring side, the same for both slices, so neither is timed by its own runtime.
//
//	drive cold N -- CMD ARGS...         run CMD N times (3 warm-up runs first): wall ms median, p95, min, mean
//	drive idle PID SECS                 RSS (ps) every 5 s and CPU time over SECS: MB median/max, CPU %
//	drive load SOCK PID SECS CLIENTS RATE  CLIENTS connections asking view in a loop, RATE submits a second;
//	                                    view latency median/p95/p99, views a second, peak RSS
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

func main() {
	a := os.Args[1:]
	switch a[0] {
	case "cold":
		n, _ := strconv.Atoi(a[1])
		cold(n, a[3:])
	case "idle":
		pid, _ := strconv.Atoi(a[1])
		secs, _ := strconv.Atoi(a[2])
		idle(pid, secs)
	case "load":
		pid, _ := strconv.Atoi(a[2])
		secs, _ := strconv.Atoi(a[3])
		clients, _ := strconv.Atoi(a[4])
		rate, _ := strconv.Atoi(a[5])
		load(a[1], pid, secs, clients, rate)
	}
}

func pct(s []float64, p float64) float64 {
	s = slices.Clone(s)
	slices.Sort(s)
	i := int(p * float64(len(s)-1))
	return s[i]
}

func cold(n int, argv []string) {
	run := func() float64 {
		c := exec.Command(argv[0], argv[1:]...)
		c.Dir = "/"
		t := time.Now()
		out, err := c.Output()
		ms := float64(time.Since(t).Microseconds()) / 1000
		if err != nil || len(out) == 0 {
			fmt.Fprintf(os.Stderr, "run failed: %v %q\n", err, out)
			os.Exit(1)
		}
		return ms
	}
	for range 3 {
		run()
	}
	var ms []float64
	sum := 0.0
	for range n {
		v := run()
		ms = append(ms, v)
		sum += v
	}
	fmt.Printf("cold %s: n=%d median=%.1fms p95=%.1fms min=%.1fms mean=%.1fms\n", strings.Join(argv, " "), n, pct(ms, 0.5), pct(ms, 0.95), pct(ms, 0), sum/float64(n))
}

// RSS in KB and CPU seconds, from ps.
func sample(pid int) (float64, float64) {
	out, err := exec.Command("/bin/ps", "-o", "rss=,time=", "-p", strconv.Itoa(pid)).Output()
	if err != nil {
		fmt.Fprintf(os.Stderr, "ps: %v\n", err)
		os.Exit(1)
	}
	f := strings.Fields(string(out))
	rss, _ := strconv.ParseFloat(f[0], 64)
	return rss, cpuSecs(f[1])
}

// ps's time: [hh:]mm:ss.cc
func cpuSecs(t string) float64 {
	s := 0.0
	for _, p := range strings.Split(t, ":") {
		v, _ := strconv.ParseFloat(p, 64)
		s = s*60 + v
	}
	return s
}

func idle(pid, secs int) {
	_, c0 := sample(pid)
	t0 := time.Now()
	var rss []float64
	for time.Since(t0) < time.Duration(secs)*time.Second {
		r, _ := sample(pid)
		rss = append(rss, r/1024)
		time.Sleep(5 * time.Second)
	}
	r, c1 := sample(pid)
	rss = append(rss, r/1024)
	wall := time.Since(t0).Seconds()
	fmt.Printf("idle pid %d over %.0fs: rss median=%.1fMB max=%.1fMB cpu=%.2fs (%.3f%% of one core)\n", pid, wall, pct(rss, 0.5), pct(rss, 1), c1-c0, 100*(c1-c0)/wall)
}

func ask(sock string, req any) (map[string]any, error) {
	c, err := net.Dial("unix", sock)
	if err != nil {
		return nil, err
	}
	defer c.Close()
	b, _ := json.Marshal(req)
	c.Write(append(b, '\n'))
	line, err := bufio.NewReaderSize(c, 1<<20).ReadBytes('\n')
	if err != nil {
		return nil, err
	}
	var v map[string]any
	return v, json.Unmarshal(line, &v)
}

func load(sock string, pid, secs, clients, rate int) {
	_, c0 := sample(pid)
	stop := time.Now().Add(time.Duration(secs) * time.Second)
	var mu sync.Mutex
	var lat []float64
	var errs, submitted atomic.Int64
	var wg sync.WaitGroup
	for range clients {
		wg.Add(1)
		go func() {
			defer wg.Done()
			var mine []float64
			for time.Now().Before(stop) {
				t := time.Now()
				v, err := ask(sock, map[string]any{"op": "view"})
				if err != nil || v["ok"] != true {
					errs.Add(1)
					continue
				}
				mine = append(mine, float64(time.Since(t).Microseconds())/1000)
			}
			mu.Lock()
			lat = append(lat, mine...)
			mu.Unlock()
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		tick := time.NewTicker(time.Second / time.Duration(rate))
		defer tick.Stop()
		for i := 0; time.Now().Before(stop); i++ {
			<-tick.C
			if v, err := ask(sock, map[string]any{"op": "submit", "id": fmt.Sprintf("load-%d", i)}); err != nil || v["ok"] != true {
				errs.Add(1)
			} else {
				submitted.Add(1)
			}
		}
	}()
	peak := 0.0
	var rss []float64
	for time.Now().Before(stop) {
		r, _ := sample(pid)
		rss = append(rss, r/1024)
		peak = max(peak, r/1024)
		time.Sleep(time.Second)
	}
	wg.Wait()
	_, c1 := sample(pid)
	v, _ := ask(sock, map[string]any{"op": "view"})
	items, _ := v["items"].([]any)
	fmt.Printf("load %ds, %d clients, %d submits/s: views=%d (%.0f/s) latency median=%.2fms p95=%.2fms p99=%.2fms errors=%d submitted=%d shown-at-end=%d rss median=%.1fMB peak=%.1fMB cpu=%.1fs (%.0f%% of one core)\n",
		secs, clients, rate, len(lat), float64(len(lat))/float64(secs), pct(lat, 0.5), pct(lat, 0.95), pct(lat, 0.99), errs.Load(), submitted.Load(), len(items), pct(rss, 0.5), peak, c1-c0, 100*(c1-c0)/float64(secs))
}
