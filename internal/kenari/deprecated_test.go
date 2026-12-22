package kenari

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestDeprecatedIsAUsableFlagAndBadTypesKeepTheRow(t *testing.T) {
	const body = `{"data":[
{"id":"legacy","endpoints":["chat"],"deprecated":true},
{"id":"current","endpoints":["chat"],"deprecated":false},
{"id":"odd-string","endpoints":["chat"],"deprecated":"yes"},
{"id":"odd-object","endpoints":["chat"],"deprecated":{"until":"soon"}},
{"id":"odd-null","endpoints":["chat"],"deprecated":null},
{"id":"good-after-bad","endpoints":["chat"]}
]}`
	now := time.Now()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(body)) }))
	defer srv.Close()
	rows, err := New(srv.URL, nil).List(context.Background())
	if err != nil || len(rows) != 6 {
		t.Fatalf("rows=%d err=%v", len(rows), err)
	}
	by := map[string]Model{}
	for _, m := range rows {
		by[m.ID] = m
	}
	if !by["legacy"].Deprecated || by["legacy"].PastSunset(now) || !by["legacy"].Chat() {
		t.Errorf("deprecated row must stay usable: %+v", by["legacy"])
	}
	for _, id := range []string{"current", "odd-string", "odd-object", "odd-null", "good-after-bad"} {
		m, ok := by[id]
		if !ok {
			t.Errorf("%s was dropped", id)
			continue
		}
		if m.Deprecated || !m.Chat() {
			t.Errorf("%s: %+v", id, m)
		}
	}
}
