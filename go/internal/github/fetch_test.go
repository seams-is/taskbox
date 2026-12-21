package github

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// The real fetch against a server on 127.0.0.1: headers sent, redirects followed only when asked, answers capped.
func TestHTTPFetch(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/moved":
			http.Redirect(w, r, "/here", http.StatusFound)
		case "/here":
			w.Write([]byte(r.Header.Get("User-Agent") + " " + r.Method))
		case "/big":
			w.Header().Set("Content-Length", "100")
			w.Write([]byte(strings.Repeat("x", 100)))
		case "/streamed":
			w.(http.Flusher).Flush() // no Content-Length: chunked
			w.Write([]byte(strings.Repeat("x", 100)))
		case "/echo":
			b := make([]byte, 100)
			n, _ := r.Body.Read(b)
			w.WriteHeader(201)
			w.Write(b[:n])
		}
	}))
	defer srv.Close()
	f := HTTPFetch()
	get := func(path string, follow bool, max int64) (Response, error) {
		return f(Request{Method: "GET", URL: srv.URL + path, Headers: headers(), Follow: follow, Max: max, TimeoutMs: 5_000})
	}
	if r, err := get("/moved", true, 0); err != nil || r.Status != 200 || string(r.Body) != "taskbox GET" {
		t.Fatalf("followed: %+v %v", r, err)
	}
	if _, err := get("/moved", false, 0); err == nil {
		t.Fatal("a redirect was followed with redirect: error")
	}
	for _, p := range []string{"/big", "/streamed"} {
		if r, err := get(p, true, 10); err != nil || !r.TooBig {
			t.Fatalf("%s: %+v %v", p, r, err)
		}
		if r, err := get(p, true, 100); err != nil || r.TooBig || len(r.Body) != 100 {
			t.Fatalf("%s at its size: %+v %v", p, r, err)
		}
	}
	r, err := f(Request{Method: "POST", URL: srv.URL + "/echo", Body: []byte(`{"a":1}`), TimeoutMs: 5_000})
	if err != nil || r.Status != 201 || !r.OK() || string(r.Body) != `{"a":1}` {
		t.Fatalf("posted: %+v %v", r, err)
	}
}
