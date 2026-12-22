// Package chat is the run lifecycle between the browser and the assistant backend: create,
// stream, cancel, reconnect (PRD §6.2, §6.3, §9). It owns no model logic. Every
// backend call passes through gate, and the tenant binding it uses is derived
// from the account in the database, never from the request.
package chat

import (
	"context"
	"database/sql"
	"errors"
	"log"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/raufimusaddiq/antares/internal/kenari"
	"github.com/raufimusaddiq/antares/internal/literouter"
	"github.com/raufimusaddiq/antares/internal/nouride"
	"github.com/raufimusaddiq/antares/internal/secrets"
	"github.com/raufimusaddiq/antares/internal/store"
	"github.com/raufimusaddiq/antares/internal/writing"
)

const (
	maxActiveRunsPerUser = 4
	reattachTries        = 3
	reconcileTimeout     = 20 * time.Second
	// defaultRunStall is how long a run may go without one real event from Hermes (a delta, a tool start or end, a prompt)
	// before it ends TIMED_OUT. Keep-alive comments do not count: Hermes can keep a stream alive for a tool that never returns.
	defaultRunStall = 10 * time.Minute
)

// Options configures Service. All fields except Now and Backoff are required.
type Options struct {
	DB      *sql.DB
	Box     *secrets.Box
	Nouride *nouride.Client
	Now     func() time.Time
	// Backoff is the wait before re-subscribing to a dropped stream; tests
	// shorten it.
	Backoff func(attempt int) time.Duration
	// Heartbeat is the SSE keep-alive interval, which is also how often an open
	// stream re-checks that the account is still eligible. Default 15s.
	Heartbeat time.Duration
	// RunStall bounds the silence of a running chat run (defaultRunStall when zero).
	RunStall time.Duration
	// The model list (internal/kenari) is what image input is checked against. Nil means image
	// input is reported unavailable (CATALOGUE_NOT_CONFIGURED), never assumed.
	Kenari *kenari.Catalogue
	// Notifier, if set, is told when a run reaches a terminal status (UXP-002).
	Notifier Notifier
	// Jobs turns the scheduled-task routes on (PRD §12 rule 6: gated on per-user isolation). Off, the routes
	// stay the 501 placeholder and the capability is reported unsupported; suspension still pauses any jobs an account has.
	Jobs bool
	// Media, if set, reads generated files (MEDIA:<path> in a reply) from the isolated media-mcp service.
	// Nil: /api/media answers 404 and the UI says the media is not available.
	Media MediaSource
	// Titler, if set, writes a chat's automatic title from its first message (title.go). Nil: the first words.
	Titler Titler
	// Summarizer, if set, writes the summary on a shared picture (summary.go). Nil: no summary, the picture is the answer.
	Summarizer Summarizer
	// Gateway reads LiteRouter usage for spending limits and the usage dashboard. Nil means costs cannot be read.
	Gateway *literouter.Client
	// IDRPerUSD converts gateway USD costs to rupiah estimates. Positive; zero uses 18000.
	IDRPerUSD float64
}

// MediaSource reads a generated media file from the caller's tenant bucket on media-mcp.
type MediaSource interface {
	Media(ctx context.Context, slug, path string) ([]byte, string, error)
}

// Notifier receives the stored terminal status of a run. It gets identifiers and
// the status only — never a title, prompt or output — and must not block.
type Notifier interface {
	RunFinished(userID, runID, chatID, status string)
}

// Service runs chats. Workers are detached from HTTP requests: a closed
// browser tab does not stop a run, and a cancel does.
type Service struct {
	db        *sql.DB
	box       *secrets.Box
	hx        *nouride.Client
	now       func() time.Time
	backoff   func(int) time.Duration
	heartbeat time.Duration
	stall     time.Duration
	notifier  Notifier
	kenari    *kenari.Catalogue
	gateway   *literouter.Client
	idrPerUSD float64

	// queueConflictHook, when set by a test, runs after a queued message was refused for a busy chat and
	// before its claim is released (queue.go), to place the run's end inside that window.
	queueConflictHook func()

	streams streamSet // open run streams, for sign-outs to stop at once (revocations.go)
	// streamOpenHook, when set by a test, runs in a run stream after the guard admitted it and before the stream
	// registers, to place a sign-out exactly in that window.
	streamOpenHook func()
	// admitHook, when set by a test, runs in a send after the chat was read and before the admission transaction, to
	// finish the chat's run (and reach a limit) exactly in that window.
	admitHook func()

	media         MediaSource
	titler        Titler
	summarizer    Summarizer
	capsMu        sync.Mutex
	caps          map[string]capsEntry // profile -> last discovered inventory (capabilities.go)
	titling       map[string]bool      // chats with a title job in flight (title.go); guarded by mu
	jobs          bool
	jobLocks      sync.Map // user id -> *sync.Mutex (jobs.go jobLock)
	jobRetryAfter string   // where the next pending job shutdown retry starts; only the retry loop touches it
	// jobHook, when set by a test, runs inside a job change after its gate, holding the account's job lock.
	jobHook func()

	base context.Context
	stop context.CancelFunc
	wg   sync.WaitGroup
	mu   sync.Mutex
	live map[string]*liveRun
}

func New(o Options) (*Service, error) {
	if o.DB == nil || o.Box == nil || o.Nouride == nil {
		return nil, errors.New("chat: database, secret box and Nouride client are required")
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	if o.Backoff == nil {
		o.Backoff = func(n int) time.Duration { return time.Duration(1<<n) * time.Second }
	}
	if o.RunStall <= 0 {
		o.RunStall = defaultRunStall
	}
	if o.Heartbeat <= 0 {
		o.Heartbeat = 15 * time.Second
	}
	if !(o.IDRPerUSD > 0) {
		o.IDRPerUSD = defaultIDRPerUSD
	}
	ctx, cancel := context.WithCancel(context.Background())
	s := &Service{db: o.DB, box: o.Box, hx: o.Nouride, now: o.Now, backoff: o.Backoff, heartbeat: o.Heartbeat, stall: o.RunStall, notifier: o.Notifier, kenari: o.Kenari, gateway: o.Gateway, idrPerUSD: o.IDRPerUSD, jobs: o.Jobs, media: o.Media, titler: o.Titler, summarizer: o.Summarizer,
		base: ctx, stop: cancel, live: map[string]*liveRun{}}
	s.wg.Add(1)
	go s.jobShutdownLoop()
	return s, nil
}

// Close stops every worker and waits for them. Runs left in flight are
// DISCONNECTED on the next start (store.RecoverRuns), not completed.
func (s *Service) Close() {
	s.stop()
	s.wg.Wait()
}

// gate is the default-deny check for a Hermes call (security-invariants §1):
// the account must be APPROVED with a READY, verified binding right now, in the
// database, with no cache. The session check happened in the HTTP guard; a
// background worker repeats the part that can change under it. A "no" is
// TENANT_NOT_READY and no request is made.
func (s *Service) gate(ctx context.Context, userID string) (nouride.Binding, string, error) {
	cred, err := store.ActiveBinding(ctx, s.db, userID)
	if err != nil {
		if errors.Is(err, store.ErrGate) {
			return nouride.Binding{}, "", &nouride.Error{Code: nouride.CodeTenantNotReady}
		}
		return nouride.Binding{}, "", err
	}
	key, err := s.box.Open(cred.Ciphertext, cred.BindingID)
	if err != nil {
		return nouride.Binding{}, "", &nouride.Error{Code: nouride.CodeTenantNotReady}
	}
	return nouride.Binding{Profile: cred.Profile, Key: key}, cred.BindingID, nil
}

func (s *Service) liveFor(runID string) *liveRun {
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, l := range s.live { // sweep finished runs past their replay window
		l.mu.Lock()
		old := l.done && time.Since(l.doneAt) > retainFinished
		l.mu.Unlock()
		if old {
			delete(s.live, id)
		}
	}
	return s.live[runID]
}

func (s *Service) register(l *liveRun) {
	s.mu.Lock()
	s.live[l.runID] = l
	s.mu.Unlock()
}

// session key stable per account (PRD §6.2 step 4); derived here, never read
// from a request.
func sessionKey(userID string) string { return "chatui:user:" + userID }

// start launches the worker for a freshly admitted run.
func (s *Service) start(run store.Run, input string, imgs *turnImages) *liveRun {
	s.autoTitle(run.UserID, run.ChatID, input) // an untitled chat gets one while the reply is written
	l := newLive(run.ID, run.UserID, run.ChatID)
	ctx, cancel := context.WithCancel(s.base)
	l.cancelWorker = cancel
	s.register(l)
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		defer cancel()
		s.runNew(ctx, l, run, input, imgs)
	}()
	return l
}

func (s *Service) runNew(ctx context.Context, l *liveRun, run store.Run, input string, imgs *turnImages) {
	b, _, err := s.gate(ctx, run.UserID)
	if err != nil {
		s.finish(l, store.RunFailed, nouride.CodeOf(err), "")
		return
	}
	choice, err := store.GetChatModel(ctx, s.db, run.UserID, run.ChatID)
	if err != nil {
		s.finish(l, store.RunFailed, nouride.CodeBackendUnavailable, "")
		return
	}
	if choice.Model == "" { // no model of the chat's own: the administrator's default for chat, when it can run; else the profile default
		if p, m, ok := s.adminChatDefault(ctx, b); ok {
			choice.Provider, choice.Model = p, m
		}
	}
	personality, err := store.Personality(ctx, s.db, run.UserID)
	if err != nil {
		s.finish(l, store.RunFailed, nouride.CodeBackendUnavailable, "")
		return
	}
	chat, err := store.GetChat(ctx, s.db, run.UserID, run.ChatID)
	if err != nil {
		s.finish(l, store.RunFailed, nouride.CodeBackendUnavailable, "")
		return
	}
	visualize := chat.Visualize
	// The built-in writing rules go to every account's run (specs/005-antislop-writing). A failing read of the switch never
	// turns them off; a text that cannot be loaded leaves the run without them and records NULL (the admin card warns).
	rules, rulesState := "", store.RulesOff
	if on, err := store.WritingRulesEnabled(ctx, s.db); on {
		if err != nil {
			log.Printf("chat: writing rules switch unreadable, rules stay on: %v", err)
		}
		if rules = writing.Text(); rules != "" {
			rulesState = store.RulesAttached
		} else {
			rulesState = ""
			log.Printf("chat: writing rules text unavailable: %v", writing.Check())
		}
	}
	if err := store.SetRunWritingRules(ctx, s.db, run.UserID, run.ID, rulesState); err != nil {
		log.Printf("chat: record writing rules: %v", err)
	}
	req := nouride.RunRequest{
		SessionID: run.HermesSession, Input: input, SessionKey: sessionKey(run.UserID), IdempotencyKey: "antares-" + run.ID,
		Provider: choice.Provider, Model: choice.Model, Reasoning: choice.Reasoning, ServiceTier: choice.ServiceTier,
		Instructions: runInstructions(rules, personality, visualize),
	}
	if imgs != nil {
		// The model that was checked for image input is the model that runs: named explicitly,
		// so a profile default that changed in between cannot swap in one that was not checked.
		req.Provider, req.Model, req.Images = imgs.provider, imgs.model, imgs.nourideImages()
	}
	// Last gate before dispatch: policy applies to the model that will actually run. A chat on the
	// profile default has it resolved and named explicitly, so a default changed or blocked since
	// admission can neither run nor be swapped for another.
	if blocked, err := store.BlockedModels(ctx, s.db); err != nil {
		s.finish(l, store.RunFailed, nouride.CodeBackendUnavailable, "")
		return
	} else if len(blocked) > 0 {
		if req.Model == "" {
			p, m, err := s.effectiveDefault(ctx, b)
			if err != nil {
				s.finish(l, store.RunFailed, "MODEL_UNAVAILABLE", "")
				return
			}
			req.Provider, req.Model = p, m
		}
		if slices.Contains(blocked, req.Model) {
			s.finish(l, store.RunFailed, "MODEL_UNAVAILABLE", "")
			return
		}
	}
	hid, err := s.hx.CreateRun(ctx, b, req)
	if err != nil {
		if ctx.Err() != nil { // cancelled while admitting
			s.finish(l, store.RunCancelled, "", "")
			return
		}
		code := nouride.CodeOf(err)
		if code == nouride.CodeUpstreamTimeout {
			// The assistant may have started it: not "failed to start", and not safe to replay.
			s.finish(l, store.RunTimedOut, code, "")
			return
		}
		s.finish(l, store.RunFailed, code, "")
		return
	}
	moved, err := store.MoveRun(s.base, s.db, run.UserID, run.ID, []string{store.RunPending}, store.RunRunning, hid, "", s.now())
	if err != nil || !moved {
		// Cancelled (or otherwise ended) while accepting it: make sure
		// the upstream run does not outlive the decision.
		s.stopUpstream(run.UserID, hid)
		s.finish(l, "", "", "")
		return
	}
	l.emit("run.started", map[string]string{"runId": run.ID, "chatId": run.ChatID}, false)
	s.follow(ctx, l, run.UserID, run.ID, b, hid)
}

// follow relays Nouride's event stream into the journal until the run ends, the
// stream breaks for good, or the run is cancelled. A stream that ends without
// a terminal frame proves nothing: the run's state is read back from Nouride.
func (s *Service) follow(ctx context.Context, l *liveRun, userID, runID string, b nouride.Binding, hid string) {
	var terminal *nouride.Normalized
	failClosed := false
	hold := "" // the tail of the reply that may be an unfinished MEDIA: tag (streamMedia)
	toolStarted := make(map[string]time.Time)
	for attempt := 0; ; attempt++ {
		// A stream can stay open (keep-alives) while a tool never returns; the run then ends TIMED_OUT rather than hanging.
		sctx, scancel := context.WithCancel(ctx)
		var stalled atomic.Bool
		var quiet *time.Timer
		quiet = time.AfterFunc(s.stall, func() {
			// The assistant is legitimately silent while a person decides: an open prompt is not a stall.
			if open, perr := store.OpenPrompts(s.base, s.db, userID, runID); perr == nil && len(open) > 0 {
				quiet.Reset(s.stall)
				return
			}
			stalled.Store(true)
			scancel()
		})
		err := s.hx.StreamEvents(sctx, b, hid, func(ev nouride.Event) error {
			quiet.Stop() // the timer only measures silence between events; an open prompt is handled where it fires
			defer quiet.Reset(s.stall)
			n := nouride.Normalize(ev)
			switch n.Kind {
			case nouride.KindDelta:
				var text string
				text, hold = streamMedia(hold, n.Text)
				if text != "" {
					l.emit("assistant.delta", map[string]string{"text": text}, false)
				}
			case nouride.KindToolStarted:
				if n.ToolID != "" {
					toolStarted[n.ToolID] = s.now()
				}
				l.emit("tool.started", map[string]string{"toolCallId": n.ToolID, "label": n.Label, "detail": n.Detail}, false)
			case nouride.KindToolCompleted:
				dur := n.DurationMs
				if dur == nil && n.ToolID != "" {
					if t0, ok := toolStarted[n.ToolID]; ok {
						ms := s.now().Sub(t0).Milliseconds()
						if ms < 0 {
							ms = 0
						}
						dur = &ms
						delete(toolStarted, n.ToolID)
					}
				}
				l.emit("tool.completed", map[string]any{"toolCallId": n.ToolID, "summary": n.Summary, "failed": n.Failed, "durationMs": dur}, false)
			case nouride.KindThinking:
				l.emit("run.thinking", map[string]any{}, false)
			case nouride.KindStatus:
				l.emit("run.status", map[string]string{"text": n.Text}, false)
			case nouride.KindApproval, nouride.KindClarify:
				if !s.holdPrompt(ctx, l, userID, runID, b, n) {
					failClosed = true
					return errStop
				}
			case nouride.KindPromptSettled:
				if n.PromptID != "" {
					if err := store.SettlePrompt(s.base, s.db, userID, runID, n.PromptID, s.now()); err != nil {
						log.Printf("chat: run %s: could not settle a prompt: %v", runID, err)
					}
				}
			case nouride.KindTerminal:
				if rest := stripMediaTags(hold); rest != "" {
					l.emit("assistant.delta", map[string]string{"text": rest}, false)
				}
				hold = ""
				t := n
				terminal = &t
				return errStop
			}
			return nil
		})
		quiet.Stop()
		scancel()
		switch {
		case ctx.Err() != nil || l.wasCancelled():
			return // the cancel path owns the outcome
		case stalled.Load() && terminal == nil && !failClosed:
			log.Printf("chat: run %s: no event from assistant for %s, ending it", runID, s.stall)
			s.stopUpstream(userID, hid)
			s.finish(l, store.RunTimedOut, nouride.CodeUpstreamTimeout, "")
			return
		case failClosed:
			s.stopUpstream(userID, hid)
			s.finish(l, store.RunFailed, nouride.CodeCapabilityNA, "")
			return
		case terminal != nil:
			u := terminal.Usage
			if u == nil { // the frame carried none: the poll is the documented source
				if st, rerr := s.reconcile(ctx, userID, hid); rerr == nil && st.Terminal() {
					u = st.Usage
				}
			}
			s.recordUsage(userID, runID, u)
			s.finishFromUpstream(l, nouride.RunStatus{State: terminal.State, Output: terminal.Output, Interrupted: terminal.Intr})
			return
		}
		_ = err // the code is not needed: the state is read back below
		st, rerr := s.reconcile(ctx, userID, hid)
		switch {
		case rerr == nil && st.Terminal():
			s.recordUsage(userID, runID, st.Usage)
			s.finishFromUpstream(l, st)
			return
		case ctx.Err() != nil:
			return
		case errors.Is(rerr, nouride.ErrRunGone):
			s.finish(l, store.RunFailed, nouride.CodeBackendUnavailable, "")
			return
		case attempt < reattachTries-1 && rerr == nil && st.State == nouride.StateRunning:
			l.emit("run.resumed", map[string]any{"runId": runID, "replace": true}, false)
			select {
			case <-time.After(s.backoff(attempt)):
			case <-ctx.Done():
				return
			}
			var gerr error
			if b, _, gerr = s.gate(ctx, userID); gerr != nil {
				s.finish(l, store.RunFailed, nouride.CodeOf(gerr), "")
				return
			}
		default:
			// Cannot tell: not running for certain, not finished. Leave it resumable.
			s.disconnect(l, userID, runID)
			return
		}
	}
}

var errStop = errors.New("stop")

// reconcile reads the run's state from Nouride with a fresh credential check.
func (s *Service) reconcile(ctx context.Context, userID, hid string) (nouride.RunStatus, error) {
	b, _, err := s.gate(ctx, userID)
	if err != nil {
		return nouride.RunStatus{}, err
	}
	cctx, cancel := context.WithTimeout(ctx, reconcileTimeout)
	defer cancel()
	return s.hx.GetRun(cctx, b, hid)
}

func (s *Service) finishFromUpstream(l *liveRun, st nouride.RunStatus) {
	switch st.State {
	case nouride.StateCompleted:
		s.finish(l, store.RunCompleted, "", st.Output)
	case nouride.StateCancelled:
		s.finish(l, store.RunCancelled, "", "")
	default: // failed, interrupted
		code := "RUN_FAILED"
		if st.Interrupted {
			code = "RUN_INTERRUPTED"
		}
		s.finish(l, store.RunFailed, code, "")
	}
}

// finish ends the run. The database decides what happened: the transition only
// applies to a run that is not already terminal, and the event sent is the
// status that is actually stored — so a late "completed" after a cancel is
// reported as cancelled, never as completed. to == "" just reports the stored
// state.
func (s *Service) finish(l *liveRun, to, code, output string) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(s.base), 10*time.Second)
	defer cancel()
	if to != "" {
		if _, err := store.MoveRun(ctx, s.db, l.userID, l.runID, store.RunSources(to), to, "", code, s.now()); err != nil {
			log.Printf("chat: run %s: could not record %s: %v", l.runID, to, err)
		}
	}
	run, err := store.GetRun(ctx, s.db, l.userID, l.runID)
	if err != nil {
		log.Printf("chat: run %s: could not read back its status: %v", l.runID, err)
		l.emit("run.failed", map[string]string{"runId": l.runID, "status": store.RunFailed, "code": nouride.CodeBackendUnavailable}, true)
		return
	}
	logRunState(run)
	if s.notifier != nil && store.RunTerminal(run.Status) {
		s.notifier.RunFinished(run.UserID, run.ID, run.ChatID, run.Status) // the stored status, so a cancel is never a completion
	}
	if store.RunTerminal(run.Status) { // no decision can still be pending on a run that is over
		if err := store.SettlePrompts(ctx, s.db, run.UserID, run.ID, s.now()); err != nil {
			log.Printf("chat: run %s: could not settle its prompts: %v", l.runID, err)
		}
	}
	if store.RunTerminal(run.Status) { // the transcript gained turns: its search index is stale
		if err := store.InvalidateChatIndex(ctx, s.db, run.UserID, run.ChatID, s.now()); err != nil {
			log.Printf("chat: run %s: could not mark search index stale: %v", l.runID, err)
		}
	}
	// The queue moves before the browser hears the end, so a client that reads the chat on run.completed
	// already sees the run its next queued message became.
	s.afterRun(run)
	l.emit(terminalEvent(run.Status), terminalPayload(run, output), store.RunTerminal(run.Status))
	if !store.RunTerminal(run.Status) { // read back a non-terminal state: leave it resumable
		l.markDetached()
	}
}

func terminalEvent(status string) string {
	switch status {
	case store.RunCompleted:
		return "run.completed"
	case store.RunCancelled:
		return "run.cancelled"
	case store.RunFailed, store.RunTimedOut:
		return "run.failed"
	}
	return "run.disconnected"
}

func terminalPayload(run store.Run, output string) map[string]any {
	p := map[string]any{"runId": run.ID, "status": run.Status}
	if run.ErrorCode != "" {
		p["code"] = run.ErrorCode
	}
	if out := stripMediaTags(output); run.Status == store.RunCompleted && out != "" {
		p["output"] = out // a generated file's location never reaches the browser (history seals it into an id)
	}
	return p
}

// disconnect leaves the run resumable: stored as DISCONNECTED, journal open,
// worker gone. A reconnect reattaches.
func (s *Service) disconnect(l *liveRun, userID, runID string) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(s.base), 10*time.Second)
	defer cancel()
	_, _ = store.MoveRun(ctx, s.db, userID, runID, store.RunSources(store.RunDisconnected), store.RunDisconnected, "", "", s.now())
	if run, err := store.GetRun(ctx, s.db, userID, runID); err == nil {
		logRunState(run)
	}
	if err := store.PauseQueueIfWaiting(ctx, s.db, userID, l.chatID, store.RunDisconnected); err != nil { // unknown state: the owner decides
		log.Printf("chat: run %s: could not pause its chat's queue: %v", runID, err)
	}
	l.emit("run.disconnected", map[string]string{"runId": runID, "status": store.RunDisconnected}, false)
	l.markDetached()
}

// stopUpstream asks Hermes to stop a run, best effort, behind the gate.
func (s *Service) stopUpstream(userID, hid string) bool {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(s.base), 15*time.Second)
	defer cancel()
	b, _, err := s.gate(ctx, userID)
	if err != nil || hid == "" {
		return false
	}
	if err := s.hx.StopRun(ctx, b, hid); err != nil {
		log.Printf("chat: upstream stop failed: %s", nouride.CodeOf(err))
		return false
	}
	return true
}

// Cancel ends the user's run. The worker's upstream connection is closed and Nouride is asked to stop; only a stop
// Nouride accepted (or an answer without a stopped count, as older Nouride sends) is recorded CANCELLED. When Nouride
// answers stopped: 0, the run's real state is read once: a finished run is shown as it finished (its reply included),
// while one still running stays CANCELLED and upstreamStopped is false so the user is told it may still be working.
// upstreamStopped is true when Nouride stopped it or it is no longer running there.
func (s *Service) Cancel(ctx context.Context, userID, runID string) (run store.Run, upstreamStopped bool, err error) {
	run, err = store.GetRun(ctx, s.db, userID, runID)
	if err != nil {
		return store.Run{}, false, err
	}
	if store.RunTerminal(run.Status) {
		return run, false, nil
	}
	ctx = context.WithoutCancel(ctx) // the stream is closed below, so the outcome must be recorded even if the browser leaves
	// A stop is not "go on", even when the run turns out to have finished: hold the queue before anything can move it.
	if err := store.PauseQueueIfWaiting(ctx, s.db, userID, run.ChatID, store.RunCancelled); err != nil {
		log.Printf("chat: run %s: could not pause its chat's queue: %v", runID, err)
	}
	l := s.liveFor(runID)
	if l != nil {
		if stop := l.markCancelled(); stop != nil {
			stop() // closes the upstream stream
		}
	}
	var probed *nouride.RunStatus
	asked := false
	if run.HermesRunID != "" {
		sctx, scancel := context.WithTimeout(context.WithoutCancel(s.base), 15*time.Second)
		b, _, gerr := s.gate(sctx, userID)
		if gerr != nil {
			scancel()
			log.Printf("chat: upstream stop failed: %s", nouride.CodeOf(gerr))
			upstreamStopped = false
		} else {
			outcome, serr := s.hx.StopRunOutcome(sctx, b, run.HermesRunID)
			scancel()
			switch {
			case serr != nil:
				log.Printf("chat: upstream stop failed: %s", nouride.CodeOf(serr))
				upstreamStopped = false
			case outcome.Reported && outcome.Stopped <= 0:
				// Nothing was stopped: read the run's real state once rather than guess.
				asked = true
				if st, rerr := s.reconcile(ctx, userID, run.HermesRunID); rerr == nil {
					probed = &st
					s.recordUsage(userID, runID, st.Usage)
					upstreamStopped = st.Terminal()
				} else {
					upstreamStopped = false
				}
			default:
				upstreamStopped = true
			}
		}
		if !asked {
			// What the run spent before it stopped still counts against the budget:
			// read Nouride's usage once. Nothing reported records nothing.
			if st, rerr := s.reconcile(ctx, userID, run.HermesRunID); rerr == nil {
				s.recordUsage(userID, runID, st.Usage)
			}
		}
	} else {
		upstreamStopped = true // never reached Nouride as far as we recorded; runNew stops it if it did
	}
	if probed != nil && probed.Terminal() {
		if l == nil {
			l = newLive(runID, userID, run.ChatID)
		}
		s.finishFromUpstream(l, *probed)
		run, err = store.GetRun(ctx, s.db, userID, runID)
		return run, upstreamStopped, err
	}
	moved, err := store.MoveRun(ctx, s.db, userID, runID, store.RunSources(store.RunCancelled), store.RunCancelled, "", "", s.now())
	if err != nil {
		return store.Run{}, false, err
	}
	if !moved { // it ended on its own between the read and the write: report what happened
		run, err = store.GetRun(ctx, s.db, userID, runID)
		return run, false, err
	}
	if err := store.SettlePrompts(ctx, s.db, userID, runID, s.now()); err != nil {
		log.Printf("chat: run %s: could not settle its prompts: %v", runID, err)
	}
	if err := store.PauseQueueIfWaiting(ctx, s.db, userID, run.ChatID, store.RunCancelled); err != nil { // a stop is not "go on"
		log.Printf("chat: run %s: could not pause its chat's queue: %v", runID, err)
	}
	if run, err = store.GetRun(ctx, s.db, userID, runID); err != nil {
		return store.Run{}, false, err
	}
	logRunState(run)
	if l != nil {
		l.emit(terminalEvent(run.Status), terminalPayload(run, ""), store.RunTerminal(run.Status))
	}
	return run, upstreamStopped, nil
}

// ErrNotSteerable is a steer for a run that is already over or never reached Hermes.
var ErrNotSteerable = errors.New("chat: run is not steerable")

// Steer sends the user's guidance into their own running run. Ownership comes
// first (a foreign run is ErrNoChat, before Hermes is contacted), then the stored
// status, then the gate. Success is Hermes' own acceptance and is announced on the
// run's journal as run.steered; nothing is appended to the transcript, and the
// guidance text is not echoed (Hermes records what it did with it).
func (s *Service) Steer(ctx context.Context, userID, runID, text string) error {
	run, err := store.GetRun(ctx, s.db, userID, runID)
	if err != nil {
		return err
	}
	if store.RunTerminal(run.Status) || run.HermesRunID == "" {
		return ErrNotSteerable
	}
	b, _, err := s.gate(ctx, userID)
	if err != nil {
		return err
	}
	if err := s.hardLimitRefusal(ctx, userID); err != nil {
		return err
	}
	if err := s.hx.SteerRun(ctx, b, run.HermesRunID, text); err != nil {
		return err
	}
	if l := s.liveFor(runID); l != nil {
		l.emit("run.steered", map[string]any{"runId": runID, "accepted": true}, false)
	}
	return nil
}

// attach returns the journal for a run, creating the worker that fills it when
// there is none: after a restart, after the worker gave up, or for a run that
// is already terminal (a one-event journal built from the stored status).
func (s *Service) attach(ctx context.Context, run store.Run) (*liveRun, error) {
	if l := s.liveFor(run.ID); l != nil && !l.isDetached() {
		return l, nil
	}
	l := newLive(run.ID, run.UserID, run.ChatID)
	if store.RunTerminal(run.Status) {
		out := ""
		if run.Status == store.RunCompleted {
			if st, err := s.reconcile(ctx, run.UserID, run.HermesRunID); err == nil && st.State == nouride.StateCompleted {
				out = st.Output
			}
		}
		l.emit(terminalEvent(run.Status), terminalPayload(run, out), true)
		s.register(l)
		return l, nil
	}
	if run.HermesRunID == "" {
		// Never confirmed upstream. Not replayed (it may have side effects).
		s.finish(l, store.RunFailed, nouride.CodeBackendUnavailable, "")
		s.register(l)
		return l, nil
	}
	b, _, err := s.gate(ctx, run.UserID)
	if err != nil {
		return nil, err
	}
	st, err := s.reconcile(ctx, run.UserID, run.HermesRunID)
	if errors.Is(err, nouride.ErrRunGone) {
		s.finish(l, store.RunFailed, nouride.CodeBackendUnavailable, "")
		s.register(l)
		return l, nil
	}
	if err != nil {
		return nil, err
	}
	switch {
	case st.Terminal():
		s.recordUsage(run.UserID, run.ID, st.Usage)
		s.finishFromUpstream(l, st)
		s.register(l)
		return l, nil
	case st.State != nouride.StateRunning:
		// unknown: neither finished nor failed (RUN-001). Stay resumable.
		l.emit("run.disconnected", map[string]string{"runId": run.ID, "status": store.RunDisconnected}, false)
		l.markDetached()
		s.register(l)
		return l, nil
	}
	if _, err := store.MoveRun(ctx, s.db, run.UserID, run.ID, []string{store.RunDisconnected}, store.RunRunning, "", "", s.now()); err != nil {
		return nil, err
	}
	l.emit("run.resumed", map[string]any{"runId": run.ID, "replace": true}, false)
	wctx, cancel := context.WithCancel(s.base)
	l.cancelWorker = cancel
	s.register(l)
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		defer cancel()
		s.follow(wctx, l, run.UserID, run.ID, b, run.HermesRunID)
	}()
	return l, nil
}

// logRunState writes the run's stored state with the PRD §13.2 identifiers (issue #114): internal user, chat and run
// ids, the state, the error code, and token usage when Hermes reported it. A run whose outcome is not known is
// DISCONNECTED and logged as "unknown", never as success. No prompt, output or key is logged.
func logRunState(run store.Run) {
	outcome := "unknown"
	switch run.Status {
	case store.RunCompleted:
		outcome = "success"
	case store.RunFailed, store.RunTimedOut:
		outcome = "failure"
	case store.RunCancelled:
		outcome = "cancelled"
	case store.RunPending, store.RunRunning:
		outcome = "running"
	}
	code := run.ErrorCode
	if code == "" {
		code = "-"
	}
	log.Printf("run user=%s chat=%s run=%s binding=%s state=%s outcome=%s error=%s", run.UserID, run.ChatID, run.ID, run.BindingID, run.Status, outcome, code)
}
