// Package github is what GitHub jobs need of GitHub (src/shell/hub.ts, setup/github-app.ts's App client and
// parsers, setup/github.ts's record and key, fetch.ts get): the box's GitHub App registers each warm VM as a
// one-job, just-in-time self-hosted runner on its org, and deletes it once the VM ends.
package github

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// Request is one HTTP call: no body when Body is nil. Follow: redirects are followed (fetch's "follow"); otherwise
// one is an error ("error"). At most Max bytes of the answer are read (0: no limit); TimeoutMs covers the whole call.
type Request struct {
	Method    string
	URL       string
	Headers   map[string]string
	Body      []byte
	Follow    bool
	Max       int64
	TimeoutMs int64
}

// Response is an answer: its status, and its body, or TooBig when that was over the request's Max.
type Response struct {
	Status int
	Body   []byte
	TooBig bool
}

// OK is fetch's ok: a 2xx status.
func (r Response) OK() bool { return r.Status >= 200 && r.Status < 300 }

// Fetch makes a call. Its error is an answer that never came (unreached, timed out, a redirect refused, the body
// cut off); every answer, a refusal too, is a Response.
type Fetch func(Request) (Response, error)

var errRedirect = errors.New("redirect") // not copy: fetch's redirect "error" refuses it

// HTTPFetch is Fetch over Go's own HTTP client.
func HTTPFetch() Fetch {
	return func(q Request) (Response, error) {
		ctx, cancel := context.WithTimeout(context.Background(), time.Duration(q.TimeoutMs)*time.Millisecond)
		defer cancel()
		var body io.Reader
		if q.Body != nil {
			body = bytes.NewReader(q.Body)
		}
		req, err := http.NewRequestWithContext(ctx, q.Method, q.URL, body)
		if err != nil {
			return Response{}, err
		}
		for k, v := range q.Headers {
			req.Header.Set(k, v)
		}
		client := &http.Client{Transport: &http.Transport{Proxy: nil}}
		if !q.Follow {
			client.CheckRedirect = func(*http.Request, []*http.Request) error { return errRedirect }
		}
		res, err := client.Do(req)
		if err != nil {
			return Response{}, err
		}
		defer res.Body.Close()
		out := Response{Status: res.StatusCode}
		if q.Max > 0 {
			if n, err := strconv.ParseInt(res.Header.Get("Content-Length"), 10, 64); err == nil && n > q.Max {
				out.TooBig = true
				return out, nil
			}
			b, err := io.ReadAll(io.LimitReader(res.Body, q.Max+1))
			if err != nil {
				return Response{}, err
			}
			if int64(len(b)) > q.Max {
				out.TooBig = true
				return out, nil
			}
			out.Body = b
			return out, nil
		}
		if out.Body, err = io.ReadAll(res.Body); err != nil {
			return Response{}, err
		}
		return out, nil
	}
}

// headers are what every call to GitHub carries.
func headers() map[string]string {
	return map[string]string{"Accept": "application/vnd.github+json", "User-Agent": "taskbox", "X-GitHub-Api-Version": "2022-11-28"}
}

// Get is a public download from GitHub with no token (fetch.ts get): capped at max bytes, ended after limitMs. why:
// "offline", "not-found", "refused" or "too-big".
func Get(f Fetch, url string, max, limitMs int64) (body []byte, why string) {
	r, err := f(Request{Method: "GET", URL: url, Headers: headers(), Follow: true, Max: max, TimeoutMs: limitMs})
	switch {
	case err != nil:
		return nil, "offline"
	case r.Status == 404:
		return nil, "not-found"
	case r.Status != 200:
		return nil, "refused"
	case r.TooBig:
		return nil, "too-big"
	}
	if r.Body == nil {
		r.Body = []byte{}
	}
	return r.Body, ""
}

// pathPart is encodeURIComponent: all but A-Z a-z 0-9 - _ . ! ~ * ' ( ) as %XX of its UTF-8.
func pathPart(s string) string {
	var b strings.Builder
	for _, c := range []byte(s) {
		if c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || strings.IndexByte("-_.!~*'()", c) >= 0 {
			b.WriteByte(c)
		} else {
			b.WriteString("%" + strings.ToUpper(strconv.FormatUint(uint64(c)|0x100, 16)[1:]))
		}
	}
	return b.String()
}
