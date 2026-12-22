package nouride

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestHelperImageStatusAndPullImage(t *testing.T) {
	const tok = "test-helper-token-at-least-32-chars-ok"

	t.Run("200 OK", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Authorization") != "Bearer "+tok {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/image":
				_ = json.NewEncoder(w).Encode(ImageStatus{
					PullTarget:  "ghcr.io/nouverse/nouride:latest",
					ActiveImage: "ghcr.io/nouverse/nouride@sha256:abc",
					ImageID:     "sha256:111",
					Digest:      "ghcr.io/nouverse/nouride@sha256:abc",
					CreatedAt:   "2026-12-07T00:00:00Z",
					Containers:  ContainerSummary{Total: 3, Running: 2, UpToDate: 2, Outdated: 1},
					LastUpdate:  &LastUpdate{At: "2026-12-07T00:00:00Z", Outcome: "kept_old", Reason: "tenant_kept_old"},
				})
			case r.Method == http.MethodPost && r.URL.Path == "/image/update":
				_ = json.NewEncoder(w).Encode(ImageUpdateResult{
					PullTarget:  "ghcr.io/nouverse/nouride:latest",
					ActiveImage: "ghcr.io/nouverse/nouride@sha256:def",
					ImageID:     "sha256:222",
					Digest:      "ghcr.io/nouverse/nouride@sha256:def",
					CreatedAt:   "2026-12-07T01:00:00Z",
					Updated:     true,
				})
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()

		h, err := NewHelper(srv.URL, tok, nil)
		if err != nil {
			t.Fatalf("NewHelper: %v", err)
		}
		st, err := h.ImageStatus(context.Background())
		if err != nil {
			t.Fatalf("ImageStatus: %v", err)
		}
		if st.Containers.Total != 3 || st.Containers.Outdated != 1 {
			t.Fatalf("unexpected status: %+v", st)
		}
		if st.LastUpdate == nil || st.LastUpdate.Outcome != "kept_old" || st.LastUpdate.Reason != "tenant_kept_old" {
			t.Fatalf("unexpected lastUpdate: %+v", st.LastUpdate)
		}

		res, err := h.PullImage(context.Background())
		if err != nil {
			t.Fatalf("PullImage: %v", err)
		}
		if !res.Updated || res.ImageID != "sha256:222" {
			t.Fatalf("unexpected pull result: %+v", res)
		}
	})

	t.Run("404 maps to ErrUnsupported", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusNotFound)
		}))
		defer srv.Close()

		h, _ := NewHelper(srv.URL, tok, nil)
		if _, err := h.ImageStatus(context.Background()); !errors.Is(err, ErrUnsupported) {
			t.Fatalf("ImageStatus 404 err = %v, want ErrUnsupported", err)
		}
		if _, err := h.PullImage(context.Background()); !errors.Is(err, ErrUnsupported) {
			t.Fatalf("PullImage 404 err = %v, want ErrUnsupported", err)
		}
	})

	t.Run("401 and 502 error classification", func(t *testing.T) {
		code := http.StatusUnauthorized
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(code)
		}))
		defer srv.Close()

		h, _ := NewHelper(srv.URL, tok, nil)
		if _, err := h.ImageStatus(context.Background()); !errors.Is(err, ErrPermanent) {
			t.Fatalf("401 ImageStatus = %v, want ErrPermanent", err)
		}
		if _, err := h.PullImage(context.Background()); !errors.Is(err, ErrPermanent) {
			t.Fatalf("401 PullImage = %v, want ErrPermanent", err)
		}

		code = http.StatusBadGateway
		if _, err := h.ImageStatus(context.Background()); !errors.Is(err, ErrRetryable) {
			t.Fatalf("502 ImageStatus = %v, want ErrRetryable", err)
		}
		if _, err := h.PullImage(context.Background()); !errors.Is(err, ErrRetryable) {
			t.Fatalf("502 PullImage = %v, want ErrRetryable", err)
		}
	})

	t.Run("422 failed compatibility check", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnprocessableEntity)
			_, _ = w.Write([]byte(`{"error":"new nouride image failed its compatibility check"}`))
		}))
		defer srv.Close()

		h, _ := NewHelper(srv.URL, tok, nil)
		_, err := h.PullImage(context.Background())
		if !errors.Is(err, ErrCheckFailed) || !errors.Is(err, ErrPermanent) {
			t.Fatalf("422 PullImage = %v, want ErrCheckFailed and ErrPermanent", err)
		}
		if err.Error() != "new nouride image failed its compatibility check" {
			t.Fatalf("422 PullImage error = %q", err.Error())
		}
	})
}
