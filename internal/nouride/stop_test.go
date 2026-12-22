package nouride

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestStopRunReadsStoppedCount(t *testing.T) {
	answer := `{"stopped":1}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/control/stop" {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write([]byte(answer))
	}))
	defer srv.Close()
	c := NewClient(ClientOptions{OriginFor: func(string) string { return srv.URL }})
	b := Binding{Profile: "u_alice001", Key: "tok-alice"}
	run := "nr.chat1.1"
	ctx := context.Background()

	if out, err := c.StopRunOutcome(ctx, b, run); err != nil || !out.Reported || out.Stopped != 1 {
		t.Fatalf("stopped 1: %+v err=%v", out, err)
	}
	answer = `{"stopped":0}`
	if out, err := c.StopRunOutcome(ctx, b, run); err != nil || !out.Reported || out.Stopped != 0 {
		t.Fatalf("stopped 0: %+v err=%v", out, err)
	}
	if err := c.StopRun(ctx, b, run); err == nil {
		t.Fatal("StopRun reported success for stopped: 0")
	}
	answer = `{"ok":true}`
	if out, err := c.StopRunOutcome(ctx, b, run); err != nil || out.Reported || out.Stopped != 0 {
		t.Fatalf("no stopped field: %+v err=%v", out, err)
	}
	if err := c.StopRun(ctx, b, run); err != nil {
		t.Fatalf("StopRun without stopped field must behave as before: %v", err)
	}
}
