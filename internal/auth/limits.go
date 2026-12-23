package auth

import (
	"context"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/raufimusaddiq/antares/internal/quota"
)

type Limits = quota.Limits

func DefaultLimits() Limits { return quota.DefaultLimits() }

const maxLimitAccounts = 10000

type accountLimit struct {
	start                                     time.Time
	runs, messages, uploads, artifacts        int
	history, drafts, streams, images, queries int
	imageFetches, queryFetches, waiting       int
	wake                                      chan struct{}
}

func (b *accountLimit) waitChan() <-chan struct{} {
	if b.wake == nil {
		b.wake = make(chan struct{})
	}
	return b.wake
}

func (b *accountLimit) wakeAll() {
	if b.wake != nil {
		close(b.wake)
		b.wake = nil
	}
}

// shortcut: counters reset on restart; use shared state before adding replicas.
type requestLimits struct {
	mu       sync.Mutex
	config   Limits
	accounts map[string]*accountLimit
	sweepAt  time.Time
}

func newRequestLimits(c Limits) *requestLimits {
	return &requestLimits{config: c, accounts: make(map[string]*accountLimit)}
}

const (
	artifactDownload = "GET /api/chats/{chatId}/messages/{seq}/artifacts/{n}"
	assetRead        = "GET /api/assets/{assetId}"
	mediaRead        = "GET /api/media"
	historyRead      = "GET /api/chats/{chatId}/messages"
	artifactPreview  = "GET /api/chats/{chatId}/messages/{seq}/artifacts/{n}/preview"
	replyImage       = "GET /api/reply-image"
	replyQuery       = "POST /api/reply-query"
)

const (
	replyImagesPerMinute  = 120
	replyQueriesPerMinute = 20
	replyFetchesAtOnce    = 4
	replyQueriesAtOnce    = 2
	replyWaitLimit        = 40
	replyWaitTimeout      = 15 * time.Second
)

// draftWrite is the shared bucket of the composer-draft and personal-template writes.
const draftWrite = "draft-write"

var draftWrites = map[string]bool{
	"PUT /api/chats/{chatId}/draft": true, "DELETE /api/chats/{chatId}/draft": true,
	"PUT /api/me/new-chat-draft": true, "DELETE /api/me/new-chat-draft": true,
	"POST /api/me/templates": true, "PUT /api/me/templates/{templateId}": true, "DELETE /api/me/templates/{templateId}": true,
	// The blog's writes (an autosave is one every second or so while typing).
	"POST /api/blog/posts": true, "PUT /api/blog/posts/{id}": true, "PATCH /api/blog/posts/{id}/settings": true,
	"DELETE /api/blog/posts/{id}": true, "POST /api/blog/posts/{id}/publish": true, "POST /api/blog/posts/{id}/unpublish": true,
	"POST /api/blog/posts/{id}/duplicate":    true,
	"POST /api/blog/posts/{id}/check/cancel": true, "PUT /api/blog/posts/{id}/blocks/{blockId}": true, "PUT /api/blog/posts/{id}/edits/{editId}": true,
}

// blogUpload is an image upload to a post; it draws from the same per-minute allowance as a chat upload.
const blogUpload = "POST /api/blog/posts/{id}/assets"

// blogCheck starts an AI check.
const blogCheck = "POST /api/blog/posts/{id}/check"

// blogAssetRead is the author reading an image back; it shares the asset-read allowance.
const blogAssetRead = "GET /api/blog/posts/{id}/assets/{assetId}"

func (a *Auth) limit(route string, next http.Handler) http.Handler {
	switch route {
	case blogUpload:
		route = "POST /api/assets"
	case blogAssetRead:
		route = assetRead
	case blogCheck:
		route = "POST /api/chats/{chatId}/messages" // a check is a run: it draws from the same per-minute allowance
	}
	switch route {
	case "POST /api/chats/{chatId}/messages", "POST /api/assets", "GET /api/runs/{runId}/events", artifactDownload, artifactPreview, assetRead, mediaRead, historyRead, replyImage, replyQuery:
	default:
		if !draftWrites[route] {
			return next
		}
		route = draftWrite
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u, _ := UserFrom(r.Context())
		retry, release := a.limits.acquire(r.Context(), u.ID, route, a.now)
		if retry != 0 {
			WriteRateLimited(w, "Account request limit reached; retry later", retry)
			return
		}
		if release != nil {
			defer release()
		}
		next.ServeHTTP(w, r)
	})
}

func (l *requestLimits) acquire(ctx context.Context, id, route string, clock func() time.Time) (int, func()) {
	l.mu.Lock()
	defer l.mu.Unlock()
	var deadline time.Time
	for {
		now := clock()
		if !now.Before(l.sweepAt) {
			for id, b := range l.accounts {
				if b.streams == 0 && b.imageFetches == 0 && b.queryFetches == 0 && b.waiting == 0 && !now.Before(b.start.Add(time.Minute)) {
					delete(l.accounts, id)
				}
			}
			l.sweepAt = now.Add(time.Minute)
		}
		b := l.accounts[id]
		if b == nil {
			if len(l.accounts) >= maxLimitAccounts {
				return -1, nil
			}
			b = &accountLimit{start: now}
			l.accounts[id] = b
		}
		if !now.Before(b.start.Add(time.Minute)) {
			b.start, b.runs, b.messages, b.uploads, b.artifacts, b.history, b.drafts, b.images, b.queries = now, 0, 0, 0, 0, 0, 0, 0, 0
		}
		retry := int((b.start.Add(time.Minute).Sub(now) + time.Second - 1) / time.Second)
		switch route {
		case "POST /api/chats/{chatId}/messages":
			// Sending a message creates a run; both budgets must admit it atomically.
			if b.runs >= l.config.RunsPerMinute || b.messages >= l.config.MessagesPerMinute {
				return retry, nil
			}
			b.runs++
			b.messages++
		case "POST /api/assets":
			if b.uploads >= l.config.UploadsPerMinute {
				return retry, nil
			}
			b.uploads++
		case artifactDownload, artifactPreview, assetRead, mediaRead:
			// Each one reads a whole transcript through a two-slot semaphore; a staged recording
			// is up to 10 MiB, so its reads share the bucket.
			if b.artifacts >= l.config.ArtifactsPerMinute {
				return retry, nil
			}
			b.artifacts++
		case historyRead:
			// Every page rebuilds the whole transcript, and a Markdown/PDF export walks all of them.
			if b.history >= l.config.HistoryPerMinute {
				return retry, nil
			}
			b.history++
		case draftWrite:
			// Each is a write transaction; the web client debounces to about one per second per open composer.
			if b.drafts >= l.config.DraftWritesPerMinute {
				return retry, nil
			}
			b.drafts++
		case "GET /api/runs/{runId}/events":
			if b.streams >= l.config.SSEConnections {
				return -1, nil // A live connection has no known release time.
			}
			b.streams++
			return 0, func() { l.mu.Lock(); b.streams--; l.mu.Unlock() }
		case replyImage, replyQuery:
			var count, used *int
			atOnce, perMinute := replyQueriesAtOnce, replyQueriesPerMinute
			if route == replyImage {
				count, used, atOnce, perMinute = &b.images, &b.imageFetches, replyFetchesAtOnce, replyImagesPerMinute
			} else {
				count, used = &b.queries, &b.queryFetches
			}
			if *count >= perMinute {
				return retry, nil
			}
			if *used < atOnce {
				*count++
				*used++
				return 0, func() { l.mu.Lock(); *used--; b.wakeAll(); l.mu.Unlock() }
			}
			if b.waiting >= replyWaitLimit {
				return 1, nil
			}
			if deadline.IsZero() {
				deadline = now.Add(replyWaitTimeout)
			}
			remaining := deadline.Sub(now)
			if remaining <= 0 || ctx.Err() != nil {
				return 1, nil
			}
			b.waiting++
			ch := b.waitChan()
			timer := time.NewTimer(remaining)
			l.mu.Unlock()
			expired := false
			select {
			case <-ctx.Done():
			case <-ch:
			case <-timer.C:
				expired = true
			}
			timer.Stop()
			l.mu.Lock()
			b.waiting--
			if expired || ctx.Err() != nil {
				return 1, nil
			}
			continue
		}
		return 0, nil
	}
}

// WriteRateLimited uses null when capacity depends on work finishing rather than a known deadline.
func WriteRateLimited(w http.ResponseWriter, message string, retry int) {
	var hint *int
	if retry > 0 {
		hint = &retry
		w.Header().Set("Retry-After", strconv.Itoa(retry))
	} else {
		w.Header().Del("Retry-After")
	}
	writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": map[string]any{
		"code": "RATE_LIMITED", "message": message, "requestId": newRequestID(), "retryAfterSeconds": hint,
	}})
}

// publicReadsPerMinute bounds the one session-less read, a shared chat (#250), for every caller together. Behind the
// edge proxy no client address is worth trusting, so the bucket is shared: a link is read by people, not polled, and a
// flood costs the flooder a 429 rather than the server its database and bandwidth.
const publicReadsPerMinute = 60

// blogReadsPerMinute bounds the public blog reads together (the list, a post, an image).
const blogReadsPerMinute = 600

// blogImagesPerMinute is the images' own allowance, so a post with many pictures cannot use up the reads for the pages.
const blogImagesPerMinute = 1200

// publicBucket is one shared per-minute allowance for a group of public routes (the blog's reads): a popular post is
// read far more often than a shared chat, so the allowance is larger, but one caller cannot drain more than it.
func (a *Auth) publicBucket(perMinute int, msg string) func(http.Handler) http.Handler {
	var (
		mu    sync.Mutex
		start time.Time
		n     int
	)
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			now := a.now()
			mu.Lock()
			if now.Sub(start) >= time.Minute {
				start, n = now, 0
			}
			n++
			over, retry := n > perMinute, int((time.Minute-now.Sub(start))/time.Second)+1
			mu.Unlock()
			if over {
				WriteRateLimited(w, msg, retry)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

func (a *Auth) publicLimit(next http.Handler) http.Handler {
	return a.publicBucket(publicReadsPerMinute, "Too many reads of shared chats; retry later")(next)
}
