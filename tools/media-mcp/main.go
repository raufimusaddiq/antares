package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"runtime/debug"
	"syscall"
	"time"
)

var revision = ""

func currentRevision() string {
	if revision != "" {
		return revision
	}
	info, ok := debug.ReadBuildInfo()
	if !ok {
		return "unavailable"
	}
	for _, s := range info.Settings {
		if s.Key == "vcs.revision" && s.Value != "" {
			return s.Value
		}
	}
	return "unavailable"
}

func main() {
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "healthcheck":
			os.Exit(runHealthcheck())
		case "token":
			os.Exit(runToken(os.Args[2:]))
		default:
			fmt.Fprintf(os.Stderr, "usage: media-mcp [healthcheck | token <slug>]\n")
			os.Exit(2)
		}
	}

	addr := envOr("MEDIA_MCP_ADDR", ":8760")
	dataDir := envOr("MEDIA_MCP_DATA_DIR", "/data")
	tokenSecret := []byte(os.Getenv("MEDIA_MCP_TOKEN_SECRET"))
	internalToken := []byte(os.Getenv("MEDIA_MCP_INTERNAL_TOKEN"))
	upstreamURL := os.Getenv("MEDIA_MCP_UPSTREAM_BASE_URL")
	upstreamKey := os.Getenv("MEDIA_MCP_UPSTREAM_API_KEY")
	envImg := os.Getenv("MEDIA_MCP_IMAGE_MODEL")
	envVid := os.Getenv("MEDIA_MCP_VIDEO_MODEL")

	if len(tokenSecret) < MinSecretLen {
		log.Fatalf("MEDIA_MCP_TOKEN_SECRET must be at least %d characters", MinSecretLen)
	}
	if len(internalToken) < MinSecretLen {
		log.Fatalf("MEDIA_MCP_INTERNAL_TOKEN must be at least %d characters", MinSecretLen)
	}

	store, err := NewStore(dataDir, envImg, envVid)
	if err != nil {
		log.Fatalf("storage init: %v", err)
	}
	kenari, err := NewKenariClient(upstreamURL, upstreamKey, KenariOptions{})
	if err != nil {
		log.Fatalf("upstream init: %v", err)
	}

	srv := &http.Server{
		Addr:              addr,
		Handler:           NewServer(tokenSecret, internalToken, store, kenari, currentRevision()),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()

	go func() {
		<-ctx.Done()
		shutCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutCtx)
	}()

	log.Printf("antares-media-mcp listening on %s (rev=%s)", addr, currentRevision())
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatalf("listen: %v", err)
	}
}

func runHealthcheck() int {
	addr := envOr("MEDIA_MCP_ADDR", ":8760")
	_, port, err := net.SplitHostPort(addr)
	if err != nil || port == "" {
		port = "8760"
	}
	client := &http.Client{Timeout: 3 * time.Second}
	resp, err := client.Get("http://127.0.0.1:" + port + "/healthz")
	if err != nil {
		return 1
	}
	_ = resp.Body.Close()
	if resp.StatusCode == http.StatusOK {
		return 0
	}
	return 1
}

func runToken(args []string) int {
	if len(args) != 1 {
		fmt.Fprintln(os.Stderr, "usage: media-mcp token <slug>")
		return 2
	}
	secret := []byte(os.Getenv("MEDIA_MCP_TOKEN_SECRET"))
	tok, err := MintTenantToken(secret, args[0])
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		return 1
	}
	fmt.Println(tok)
	return 0
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
