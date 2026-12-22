package blog

import (
	"context"
	"database/sql"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/raufimusaddiq/antares/internal/modelpolicy"
	"github.com/raufimusaddiq/antares/internal/nouride"
	"github.com/raufimusaddiq/antares/internal/store"
	"github.com/raufimusaddiq/antares/internal/writing"
)

// The AI check: one run of the author's own assistant (their own binding, chosen by the backend, never by the browser) over
// a pinned version of the draft. Antares only asks and validates; Hermes does the work (constitution II). A check has a
// Hermes session of its own and no Antares chat, so it appears in no list. Its state is kept here, not in the chats' run
// table, and a check that cannot be shown to have finished is never shown as finished.

//go:embed blog_prompt.txt
var checkPrompt string

const (
	checkTimeout     = 6 * time.Minute
	maxChecksPerUser = 2
	maxChecksPer24h  = 30 // a rolling 24 hours, not a calendar day
	maxCheckInput    = 120 << 10
)

var (
	ErrBudget       = errors.New("blog: the daily spending limit is reached")
	ErrSpendUnknown = errors.New("blog: spending cannot be checked")
	ErrNoCheck      = errors.New("blog: no check")
	ErrCheckRunning = errors.New("blog: a check is already running")
	ErrUnavailable  = errors.New("blog: checking is not available")
	ErrStale        = errors.New("blog: the draft changed after the check")
	ErrTooLong      = errors.New("blog: the draft is longer than a check can read")
	ErrSuperseded   = errors.New("blog: a newer check exists")
	ErrNeedsAck     = errors.New("blog: this block needs the author's acknowledgement")
	ErrNoReadyCheck = errors.New("blog: there is no finished check of this version")
)

// Runner is the part of the Nouride client a check uses.
type Runner interface {
	CreateSession(ctx context.Context, b nouride.Binding) (string, error)
	CreateRun(ctx context.Context, b nouride.Binding, r nouride.RunRequest) (string, error)
	StreamEvents(ctx context.Context, b nouride.Binding, runID string, fn func(nouride.Event) error) error
	GetRun(ctx context.Context, b nouride.Binding, runID string) (nouride.RunStatus, error)
	StopRun(ctx context.Context, b nouride.Binding, runID string) error
	Discover(ctx context.Context, b nouride.Binding) (nouride.Inventory, error)
	DeleteSession(ctx context.Context, b nouride.Binding, sessionID string) error
	ModelOptions(ctx context.Context, b nouride.Binding, refresh bool) (nouride.ModelCatalog, error)
}

// Spend is the account's spending rule, which a check is subject to like any run.
type Spend interface {
	HardLimitReached(ctx context.Context, userID string) (bool, error)
}

// checkPromptVersion is the first line of the instruction ("blog-check v3"), kept with every check so a result can be
// traced to the instruction that produced it.
func checkPromptVersion() string {
	line, _, _ := strings.Cut(checkPrompt, "\n")
	return strings.TrimSpace(line)
}

// TooManyChecksError is ErrTooMany with what the author needs to know: two checks are running now (Running), or the rolling 24 hours are used up and
// the oldest check in them ages out at RetryAt.
type TooManyChecksError struct {
	Running bool
	RetryAt string
}

func (e TooManyChecksError) Error() string        { return ErrTooMany.Error() }
func (e TooManyChecksError) Is(target error) bool { return target == ErrTooMany }

func (s *Service) tooManyChecks(ctx context.Context, q querier, author, since string) error {
	var running int
	_ = q.QueryRowContext(ctx, `SELECT COUNT(*) FROM post_checks WHERE author_id = ? AND state = 'running'`, author).Scan(&running)
	if running >= maxChecksPerUser {
		return TooManyChecksError{Running: true}
	}
	var oldest string
	_ = q.QueryRowContext(ctx, `SELECT COALESCE(MIN(started_at), '') FROM post_checks WHERE author_id = ? AND started_at >= ?`, author, since).Scan(&oldest)
	if t, err := time.Parse("2006-01-02T15:04:05.000000000Z", oldest); err == nil {
		return TooManyChecksError{RetryAt: t.Add(24 * time.Hour).UTC().Format(time.RFC3339)}
	}
	return ErrTooMany
}

// styleAddendum follows the shared writing rules in a check's instructions (specs/005-antislop-writing, contracts/rules-text.md).
const styleAddendum = "These rules apply to the text you write in notes and block titles and fallbacks. Where the author's own draft breaks them, " +
	"add a note of kind \"style\" (what kind of problem, where). For this check only, the allowed note kinds are \"clarity\", \"fact\", \"missing-context\", \"unsourced\" and \"style\", " +
	"which overrides the list in the reply format above. Never rewrite the draft."

// checkInstructions is the check's instruction text and what it carried: the versioned prompt, then (when the administrator has not
// switched them off) the built-in writing rules and the style-note paragraph. The state is store.RulesAttached, store.RulesOff or ""
// (expected, but the text could not be loaded: the check still runs without it). A failing read of the switch keeps the rules on.
func (s *Service) checkInstructions(ctx context.Context) (text, state string) {
	on, err := store.WritingRulesEnabled(ctx, s.db)
	if err != nil {
		log.Printf("blog: writing rules switch unreadable, rules stay on: %v", err)
	}
	if !on {
		return checkPrompt, store.RulesOff
	}
	rules := writing.Text()
	if rules == "" {
		log.Printf("blog: writing rules text unavailable: %v", writing.Check())
		return checkPrompt, ""
	}
	return checkPrompt + "\n\n" + rules + "\n\n" + styleAddendum, store.RulesAttached
}

func rulesArg(state string) any {
	if state == "" {
		return nil
	}
	return state
}

// CheckView is a check as the author sees it.
type CheckView struct {
	ID       string      `json:"id"`
	Progress *Progress   `json:"progress,omitempty"`
	State    string      `json:"state"`
	Reason   string      `json:"reason"`
	Notes    []Note      `json:"notes"`
	Notices  []string    `json:"notices"`
	Blocks   []BlockView `json:"blocks"`
	Edits    []EditView  `json:"edits"`
}

// Progress is where a check is (specs/006-ai-editor-blog): the step its run is in, read from the run's own events, when that step began, when
// the last event arrived, how many lookups were started, and the server's time so the browser can tick its own clock without trusting it.
type Progress struct {
	Stage       string `json:"stage"` // reading, searching, writing
	StageSince  string `json:"stageSince"`
	LastEventAt string `json:"lastEventAt"`
	Lookups     int    `json:"lookups"`
	StartedAt   string `json:"startedAt"`
	Now         string `json:"now"`
}

// progressWriteGap is how often a sign of life is written when the step has not changed.
const progressWriteGap = 2 * time.Second

type progressState struct {
	stage   string
	lookups int
	wrote   time.Time
}

// noteProgress records what an upstream event says about the step. A step change (or a new lookup) is written at once; anything else only
// refreshes the last sign of life, at most once every progressWriteGap.
func (s *Service) noteProgress(ctx context.Context, id, author string, st *progressState, kind nouride.Kind) {
	next, count := st.stage, st.lookups
	switch kind {
	case nouride.KindToolStarted:
		next, count = "searching", count+1
	case nouride.KindDelta:
		next = "writing"
	}
	changed := next != st.stage || count != st.lookups
	if !changed && time.Since(st.wrote) < progressWriteGap {
		return
	}
	now := s.stamp()
	_, err := s.db.ExecContext(ctx, `UPDATE post_checks SET stage = ?, stage_at = CASE WHEN stage = ? THEN stage_at ELSE ? END, lookups = ?, last_event_at = ?
		WHERE id = ? AND author_id = ? AND state = 'running'`, next, next, now, count, now, id, author)
	if err != nil {
		return // progress is a courtesy: a failed write must not fail the check
	}
	st.stage, st.lookups, st.wrote = next, count, time.Now()
}

// BlockView is one proposed block.
type BlockView struct {
	ID        string   `json:"id"`
	Kind      string   `json:"kind"`
	AfterNode int      `json:"afterNode"`
	Markup    string   `json:"markup"`
	Fallback  string   `json:"fallback"`
	Decision  string   `json:"decision"`
	NeedsAck  bool     `json:"needsAck"`
	Sources   []Source `json:"sources"`
}

type checkRuntime struct {
	mu     sync.Mutex
	cancel map[string]context.CancelFunc
	wg     sync.WaitGroup
	base   context.Context
	stop   context.CancelFunc
}

func (s *Service) initChecks() {
	ctx, cancel := context.WithCancel(context.Background())
	s.rt = &checkRuntime{cancel: map[string]context.CancelFunc{}, base: ctx, stop: cancel}
	// A check that was running when the last process stopped has no worker now. It is not finished and not replayed.
	now := s.stamp()
	_, err := s.db.Exec(`UPDATE posts SET status = (SELECT prev_status FROM post_checks c WHERE c.post_id = posts.id AND c.state = 'running')
		WHERE status = 'checking' AND EXISTS (SELECT 1 FROM post_checks c WHERE c.post_id = posts.id AND c.state = 'running')`)
	if err == nil {
		_, err = s.db.Exec(`UPDATE post_checks SET state = 'failed', reason = 'disconnected', finished_at = ? WHERE state = 'running'`, now)
	}
	if err != nil {
		log.Printf("blog: recover checks: %v", err)
	}
}

// Close stops every running check's worker and waits for them. Their rows are left running and recovered on the next start.
func (s *Service) Close() {
	if s.rt == nil {
		return
	}
	s.rt.stop()
	s.rt.wg.Wait()
}

// Check modes (ANTARES_BLOG_CHECK; ParseCheckMode is strict): the AI check is on by default. "off" is the escape hatch (nobody can start a check); "smoke"
// lets only the synthetic test accounts use it, which proves a deployment end to end before users can.
const (
	CheckOff   = "off"
	CheckSmoke = "smoke"
	CheckOn    = "on"
)

func (s *Service) checksConfigured() bool { return s.hx != nil && s.box != nil }

// checkAllowed says whether this author may use the check at all under the configured mode.
func (s *Service) checkAllowed(ctx context.Context, author string) bool {
	switch s.checkMode {
	case CheckOff:
		return false
	case CheckSmoke:
		var issuer string
		if err := s.db.QueryRowContext(ctx, `SELECT google_issuer FROM users WHERE id = ?`, author).Scan(&issuer); err != nil {
			return false
		}
		return issuer == store.SyntheticIssuer
	case CheckOn:
		return true
	}
	return false // a mode that is none of the three never widens exposure
}

// ParseCheckMode reads ANTARES_BLOG_CHECK strictly: surrounding space and case are forgiven, an empty value is the default (on),
// and anything else that is not on, smoke or off is an error. New turns an error into "off", so a typo in a switch flipped
// during an incident can neither leave the check open to everyone nor stop the product from starting.
func ParseCheckMode(raw string) (string, error) {
	switch m := strings.ToLower(strings.TrimSpace(raw)); m {
	case "", CheckOn:
		return CheckOn, nil
	case CheckSmoke, CheckOff:
		return m, nil
	default:
		return "", fmt.Errorf("blog: ANTARES_BLOG_CHECK must be on, smoke or off, not %q", raw)
	}
}

// binding is the author's own credential, read from the database now: no cache, and no account that is not eligible.
func (s *Service) binding(ctx context.Context, author string) (nouride.Binding, error) {
	if !s.checksConfigured() {
		return nouride.Binding{}, ErrUnavailable
	}
	cred, err := store.ActiveBinding(ctx, s.db, author)
	if err != nil {
		return nouride.Binding{}, ErrUnavailable
	}
	key, err := s.box.Open(cred.Ciphertext, cred.BindingID)
	if err != nil {
		return nouride.Binding{}, ErrUnavailable
	}
	return nouride.Binding{Profile: cred.Profile, Key: key}, nil
}

// Capabilities says what this author may do right now. Checking needs the assistant to be able to search the web, and it is
// reported available only when the assistant confirms that under the author's own binding: nothing is assumed.
//
// The probe is a call to Hermes, and the page asks on every load, so the answer is kept per author for a short while (longer
// when it says yes than when it says no, so a recovering assistant is noticed soon).
func (s *Service) Capabilities(ctx context.Context, author string) (writing, check, webSearch bool) {
	now := s.now()
	s.capMu.Lock()
	e, ok := s.capCache[author]
	s.capMu.Unlock()
	if ok && now.Before(e.until) {
		return true, e.web, e.web
	}
	web := s.probeWebSearch(ctx, author)
	ttl := 10 * time.Second
	if web {
		ttl = 45 * time.Second
	}
	s.capMu.Lock()
	if s.capCache == nil {
		s.capCache = map[string]capEntry{}
	}
	if len(s.capCache) > 5000 {
		s.capCache = map[string]capEntry{}
	}
	s.capCache[author] = capEntry{web: web, until: now.Add(ttl)}
	s.capMu.Unlock()
	return true, web, web
}

type capEntry struct {
	web   bool
	until time.Time
}

func (s *Service) probeWebSearch(ctx context.Context, author string) bool {
	if !s.checkAllowed(ctx, author) {
		return false
	}
	b, err := s.binding(ctx, author)
	if err != nil {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	inv, err := s.hx.Discover(ctx, b)
	if err != nil {
		return false
	}
	for _, t := range inv.Toolsets {
		if t.Status == nouride.StatusAvailable && (t.Name == "web" || slices.Contains(t.Tools, "web_search")) {
			return true
		}
	}
	return false
}

// stopStale ends the workers of a post's checks that an edit made out of date: their answer would be dropped anyway.
func (s *Service) stopStale(ctx context.Context, postID string) {
	rows, err := s.db.QueryContext(ctx, `SELECT id FROM post_checks WHERE post_id = ? AND state = 'out_of_date'`, postID)
	if err != nil {
		return
	}
	var ids []string
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil {
			ids = append(ids, id)
		}
	}
	rows.Close()
	s.rt.mu.Lock()
	defer s.rt.mu.Unlock()
	for _, id := range ids {
		if cancel, ok := s.rt.cancel[id]; ok {
			cancel()
		}
	}
}

// ---- reading ----

func latestCheck(ctx context.Context, q querier, author, postID string) (*CheckView, error) {
	return readCheck(ctx, q, `SELECT id, state, reason, notes, notices FROM post_checks WHERE post_id = ? AND author_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1`, postID, author)
}

func readCheck(ctx context.Context, q querier, query string, args ...any) (*CheckView, error) {
	var c CheckView
	var notes, notices string
	err := q.QueryRowContext(ctx, query, args...).Scan(&c.ID, &c.State, &c.Reason, &notes, &notices)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNoCheck
	}
	if err != nil {
		return nil, err
	}
	var pr Progress
	if err := q.QueryRowContext(ctx, `SELECT stage, stage_at, last_event_at, lookups, started_at FROM post_checks WHERE id = ?`, c.ID).Scan(&pr.Stage, &pr.StageSince, &pr.LastEventAt, &pr.Lookups, &pr.StartedAt); err != nil {
		return nil, err
	}
	if pr.StageSince == "" { // a check from before progress was kept
		pr.StageSince = pr.StartedAt
	}
	if pr.LastEventAt == "" {
		pr.LastEventAt = pr.StartedAt
	}
	pr.Now = time.Now().UTC().Format("2006-01-02T15:04:05.000000000Z")
	c.Progress = &pr
	c.Notes, c.Notices, c.Blocks, c.Edits = []Note{}, []string{}, []BlockView{}, []EditView{}
	_ = json.Unmarshal([]byte(notes), &c.Notes)
	_ = json.Unmarshal([]byte(notices), &c.Notices)
	if c.Notes == nil {
		c.Notes = []Note{}
	}
	if c.Notices == nil {
		c.Notices = []string{}
	}
	anchors, err := currentAnchors(ctx, q, c.ID)
	if err != nil {
		return nil, err
	}
	rows, err := q.QueryContext(ctx, `SELECT id, kind, anchor, anchor_text, markup, fallback, decision, needs_ack FROM post_blocks WHERE check_id = ? ORDER BY position`, c.ID)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var b BlockView
		var ack int
		var anchorText string
		if err := rows.Scan(&b.ID, &b.Kind, &b.AfterNode, &anchorText, &b.Markup, &b.Fallback, &b.Decision, &ack); err != nil {
			rows.Close()
			return nil, err
		}
		if anchorText != "" && anchors != nil { // placed again in the draft as it is now; -1 when its part is gone
			b.AfterNode = relocate(anchors, anchorText, b.AfterNode)
		}
		b.NeedsAck, b.Sources = ack == 1, []Source{}
		c.Blocks = append(c.Blocks, b)
	}
	rows.Close()
	if c.Edits, err = readEdits(ctx, q, c.ID); err != nil {
		return nil, err
	}
	for i := range c.Blocks {
		srows, err := q.QueryContext(ctx, `SELECT url, title, retrieved_at, verified FROM block_sources WHERE block_id = ? ORDER BY position`, c.Blocks[i].ID)
		if err != nil {
			return nil, err
		}
		for srows.Next() {
			var s Source
			var v int
			if err := srows.Scan(&s.URL, &s.Title, &s.RetrievedAt, &v); err != nil {
				srows.Close()
				return nil, err
			}
			s.Verified = v == 1
			c.Blocks[i].Sources = append(c.Blocks[i].Sources, s)
		}
		srows.Close()
	}
	return &c, nil
}

// GetCheck is the post's latest check.
func (s *Service) GetCheck(ctx context.Context, author, postID string) (*CheckView, error) {
	p, err := loadPost(ctx, s.db, author, postID) // already carries the latest check
	if err != nil {
		return nil, err
	}
	if p.Check == nil {
		return nil, ErrNoCheck
	}
	return p.Check, nil
}

// ---- starting ----

// StartCheck pins the author's head version and starts a run over it.
func (s *Service) StartCheck(ctx context.Context, author, postID string) (*CheckView, error) {
	b, err := s.binding(ctx, author)
	if err != nil {
		return nil, err
	}
	// A check spends like a run, so it is refused under the same daily hard limit as a message.
	if s.spend != nil {
		reached, err := s.spend.HardLimitReached(ctx, author)
		if err != nil {
			return nil, fmt.Errorf("%w: %v", ErrSpendUnknown, err)
		}
		if reached {
			return nil, ErrBudget
		}
	}
	// The same answer the page was given: if the assistant cannot be confirmed to search the web, no check is started.
	if _, check, _ := s.Capabilities(ctx, author); !check {
		return nil, ErrUnavailable
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	cur, err := loadPost(ctx, tx, author, postID)
	if err != nil {
		return nil, err
	}
	input, draft, err := checkInput(cur.Title, cur.Doc)
	if err != nil {
		return nil, err
	}
	var n int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM post_checks WHERE post_id = ? AND author_id = ? AND state = 'running'`, postID, author).Scan(&n); err != nil {
		return nil, err
	}
	if n > 0 {
		return nil, ErrCheckRunning
	}
	id, now := store.NewID(), s.stamp()
	// One statement counts and inserts, so two starts cannot both pass the per-author cap.
	since := s.now().UTC().Add(-24 * time.Hour).Format("2006-01-02T15:04:05.000000000Z")
	ins, err := tx.ExecContext(ctx, `INSERT INTO post_checks (id, post_id, author_id, version, state, prev_status, started_at, prompt_version, stage_at, last_event_at)
		SELECT ?, ?, ?, ?, 'running', ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM post_checks WHERE author_id = ? AND state = 'running') < ?
		AND (SELECT COUNT(*) FROM post_checks WHERE author_id = ? AND started_at >= ?) < ?`,
		id, postID, author, cur.LatestVersion, cur.Status, now, checkPromptVersion(), now, now, author, maxChecksPerUser, author, since, maxChecksPer24h)
	if err != nil {
		if isUnique(err) { // another start won the race for this post
			return nil, ErrCheckRunning
		}
		return nil, err
	}
	if n, _ := ins.RowsAffected(); n == 0 {
		return nil, s.tooManyChecks(ctx, tx, author, since)
	}
	if cur.Status == "draft" || cur.Status == "unpublished" || cur.Status == "ready" {
		if _, err := tx.ExecContext(ctx, `UPDATE posts SET status = 'checking' WHERE id = ? AND author_id = ?`, postID, author); err != nil {
			return nil, err
		}
	}
	view, err := readCheck(ctx, tx, `SELECT id, state, reason, notes, notices FROM post_checks WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	s.rt.wg.Add(1)
	wctx, cancel := context.WithTimeout(s.rt.base, checkTimeout)
	s.rt.mu.Lock()
	s.rt.cancel[id] = cancel
	s.rt.mu.Unlock()
	go func() {
		defer s.rt.wg.Done()
		defer func() {
			cancel()
			s.rt.mu.Lock()
			delete(s.rt.cancel, id)
			s.rt.mu.Unlock()
		}()
		s.runCheck(wctx, id, author, postID, input, draft, b)
	}()
	return view, nil
}

// checkInput numbers the draft's top-level parts so the assistant can point at them, and counts them.
func checkInput(title string, doc json.RawMessage) (string, DraftInput, error) {
	var root node
	if err := json.Unmarshal(doc, &root); err != nil {
		return "", DraftInput{}, ErrInvalid
	}
	d := DraftInput{Title: strings.TrimSpace(title)}
	var b strings.Builder
	b.WriteString("TITLE: " + d.Title + "\n\n")
	words := 0
	for i, n := range root.Content {
		t := strings.TrimSpace(nodeText(n))
		words += len(strings.Fields(t))
		fmt.Fprintf(&b, "[%d] %s\n\n", i, t)
		d.Parts, d.Anchors = append(d.Parts, t), append(d.Anchors, anchorOf(n))
	}
	if words == 0 || len(root.Content) == 0 {
		return "", DraftInput{}, ErrInvalid // nothing to check
	}
	if b.Len() > maxCheckInput {
		return "", DraftInput{}, ErrTooLong
	}
	return b.String(), d, nil
}

func nodeText(n node) string {
	switch n.Type {
	case "text":
		return n.Text
	case "hardBreak":
		return "\n"
	case "image":
		if alt, _ := n.Attrs["alt"].(string); alt != "" {
			return "(image: " + alt + ")"
		}
		return "(image)"
	case "horizontalRule":
		return "---"
	}
	var parts []string
	for _, c := range n.Content {
		parts = append(parts, nodeText(c))
	}
	sep := ""
	switch n.Type {
	case "bulletList", "orderedList", "blockquote", "listItem":
		sep = "\n"
	}
	t := strings.Join(parts, sep)
	switch n.Type {
	case "heading":
		return "## " + t
	case "listItem":
		return "- " + t
	}
	return t
}

// ---- running ----

var (
	errDone   = errors.New("done")
	errPrompt = errors.New("the run asked a question nobody can answer")
)

type outcome struct {
	state, reason string
	result        *Result
	// skip: the service is shutting down. Nothing is recorded: the row stays running and the next start marks it failed
	// (disconnected), which is the truth: it was not finished and the author did not cancel it.
	skip bool
	// sessionID is the upstream session made for the check, deleted when the check is over; usage is what the run reported.
	sessionID string
	usage     *nouride.Usage
}

func (s *Service) runCheck(ctx context.Context, id, author, postID, input string, draft DraftInput, b nouride.Binding) {
	out := s.driveRun(ctx, id, author, input, draft, b)
	bg, cancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
	defer cancel()
	if out.sessionID != "" { // the session is single-use: it must not pile up in the author's workspace
		defer func() {
			if err := s.hx.DeleteSession(bg, b, out.sessionID); err != nil && !errors.Is(err, nouride.ErrSessionGone) {
				log.Printf("blog: delete check session: %v", err)
			}
		}()
	}
	if out.usage != nil { // spent whether or not the author still wanted the answer
		u := out.usage
		_, _ = s.db.ExecContext(bg, `UPDATE post_checks SET usage_model = NULLIF(?, ''), input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, cache_write_tokens = ?
			WHERE id = ? AND author_id = ? AND input_tokens IS NULL`, u.Model, u.Input, u.Output, u.CacheRead, u.CacheWrite, id, author)
	}
	if out.skip {
		return
	}
	// Default deny holds for as long as the run does: an account suspended or no longer ready while it ran gets no result.
	if out.state == "ready" {
		if _, err := store.ActiveBinding(bg, s.db, author); err != nil {
			out = outcome{state: "cancelled"}
		}
	}
	if err := s.finishCheck(bg, id, author, postID, out); err != nil {
		log.Printf("blog: finish check: %v", err)
	}
}

func (s *Service) driveRun(ctx context.Context, id, author, input string, draft DraftInput, b nouride.Binding) (out outcome) {
	var sid string
	var usage *nouride.Usage
	defer func() { out.sessionID, out.usage = sid, usage }()
	failed := func(reason string) outcome { return outcome{state: "failed", reason: reason} }
	stop := func(runID string) {
		if runID != "" {
			_ = s.hx.StopRun(context.WithoutCancel(ctx), b, runID)
		}
	}
	// ctx is cancelled for two reasons: the author cancelled (the row already says so, the answer is ignored) or the time ran out.
	ended := func(runID string) outcome {
		stop(runID)
		if s.rt.base.Err() != nil {
			return outcome{skip: true}
		}
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return outcome{state: "timed_out"}
		}
		return outcome{state: "cancelled"}
	}

	sid, err := s.hx.CreateSession(ctx, b)
	if err != nil {
		if ctx.Err() != nil {
			return ended("")
		}
		return failed("error")
	}
	// The account's one stable, server-derived key (PRD MEM-002), the same the chats use: a check does not mint a memory scope of
	// its own.
	// Policy applies to the model that will actually run, as for a chat: with a block list, the profile default is resolved and
	// named explicitly, so a blocked model cannot run and a default changed since cannot be swapped in.
	var provider, model string
	// The administrator's default for the assistant that checks posts, when it can run; else the profile default as before.
	if def := modelpolicy.Default(ctx, s.db, s.catalogue, "blog_assistant", s.now()); def != "" {
		cat, err := s.hx.ModelOptions(ctx, b, false)
		if ctx.Err() != nil {
			return ended("")
		}
		if err == nil && cat.Provider != "" {
			provider, model = cat.Provider, def
		}
	}
	if blocked, err := store.BlockedModels(ctx, s.db); model != "" && err == nil && !slices.Contains(blocked, model) {
		// the default chosen above is on (modelpolicy.Default never returns a switched-off model): nothing more to resolve
	} else if err != nil {
		if ctx.Err() != nil {
			return ended("")
		}
		return failed("error")
	} else if len(blocked) > 0 {
		cat, err := s.hx.ModelOptions(ctx, b, false)
		if ctx.Err() != nil {
			return ended("")
		}
		if err != nil || cat.Model == "" {
			return failed("error") // a block list exists and the default cannot be determined: refused, not assumed allowed
		}
		for _, m := range blocked {
			if m == cat.Model {
				return failed("error")
			}
		}
		provider, model = cat.Provider, cat.Model
	}
	instructions, rulesState := s.checkInstructions(ctx)
	if _, err := s.db.ExecContext(context.WithoutCancel(ctx), `UPDATE post_checks SET writing_rules = ? WHERE id = ? AND author_id = ?`, rulesArg(rulesState), id, author); err != nil {
		log.Printf("blog: record writing rules: %v", err)
	}
	req := nouride.RunRequest{SessionID: sid, Agent: nouride.AgentBlogCheck, Provider: provider, Model: model, Input: input, SessionKey: "chatui:user:" + author, IdempotencyKey: "antares-blog-" + id, Instructions: instructions}
	runID, err := s.hx.CreateRun(ctx, b, req)
	if err != nil {
		if ctx.Err() != nil {
			return ended("")
		}
		if nouride.CodeOf(err) == nouride.CodeUpstreamTimeout {
			return outcome{state: "timed_out"} // it may or may not have started
		}
		return failed("error")
	}
	sid = nouride.SessionForRun(runID, sid)
	_, _ = s.db.ExecContext(context.WithoutCancel(ctx), `UPDATE post_checks SET hermes_session = ?, hermes_run = ? WHERE id = ? AND state = 'running'`, sid, runID, id)

	var terminal *nouride.Normalized
	prog := progressState{stage: "reading"}
	err = s.hx.StreamEvents(ctx, b, runID, func(ev nouride.Event) error {
		n := nouride.Normalize(ev)
		if n.Kind != nouride.KindTerminal {
			s.noteProgress(ctx, id, author, &prog, n.Kind)
		}
		switch n.Kind {
		case nouride.KindApproval, nouride.KindClarify:
			return errPrompt
		case nouride.KindTerminal:
			terminal = &n
			return errDone
		}
		return nil
	})
	switch {
	case errors.Is(err, errPrompt):
		stop(runID)
		return failed("error")
	case ctx.Err() != nil:
		return ended(runID)
	}
	if terminal == nil {
		// The stream ended without saying how the run ended, which proves nothing: ask Nouride.
		if err != nil && nouride.CodeOf(err) == nouride.CodeUpstreamTimeout {
			stop(runID)
			return outcome{state: "timed_out"}
		}
		st, gerr := s.hx.GetRun(ctx, b, runID)
		if gerr != nil || !st.Terminal() {
			stop(runID)
			return failed("disconnected")
		}
		terminal = &nouride.Normalized{Kind: nouride.KindTerminal, State: st.State, Output: st.Output, Intr: st.Interrupted}
	}
	usage = terminal.Usage
	switch terminal.State {
	case nouride.StateCompleted:
	case nouride.StateCancelled:
		return outcome{state: "cancelled"}
	default:
		return failed("error")
	}
	output := terminal.Output
	if output == "" {
		if st, gerr := s.hx.GetRun(ctx, b, runID); gerr == nil {
			output = st.Output
		}
	}
	res, err := ParseEnvelopeParts([]byte(output), draft, s.now())
	if err != nil {
		log.Printf("blog: check %s: unusable reply (%d bytes, run state %s): %v", id, len(output), terminal.State, err)
		return failed("unusable")
	}
	return outcome{state: "ready", result: &res}
}

// finishCheck records the outcome, but only if the check is still the running one: an author who cancelled, or a draft that
// changed, has already decided and the late answer is dropped.
func (s *Service) finishCheck(ctx context.Context, id, author, postID string, out outcome) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	now := s.stamp()
	var notes, notices []byte = []byte("[]"), []byte("[]")
	if out.result != nil {
		notes, _ = json.Marshal(out.result.Notes)
		notices, _ = json.Marshal(out.result.Notices)
	}
	res, err := tx.ExecContext(ctx, `UPDATE post_checks SET state = ?, reason = ?, notes = ?, notices = ?, finished_at = ? WHERE id = ? AND author_id = ? AND state = 'running'`,
		out.state, out.reason, string(notes), string(notices), now, id, author)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil
	}
	if out.result != nil {
		for i, bl := range out.result.Blocks {
			bid := store.NewID()
			ack := 0
			if bl.NeedsAck {
				ack = 1
			}
			if _, err := tx.ExecContext(ctx, `INSERT INTO post_blocks (id, check_id, post_id, author_id, position, anchor, anchor_text, kind, markup, fallback, needs_ack) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
				bid, id, postID, author, i, bl.AfterNode, bl.Anchor, bl.Kind, bl.Markup, bl.Fallback, ack); err != nil {
				return err
			}
			for j, src := range bl.Sources {
				if _, err := tx.ExecContext(ctx, `INSERT INTO block_sources (block_id, position, url, title, retrieved_at, verified) VALUES (?,?,?,?,?,0)`, bid, j, src.URL, src.Title, src.RetrievedAt); err != nil {
					return err
				}
			}
		}
	}
	if out.result != nil {
		for i, e := range out.result.Edits {
			if _, err := tx.ExecContext(ctx, `INSERT INTO post_edits (id, check_id, post_id, author_id, position, kind, part, anchor, original, proposed, reason) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
				store.NewID(), id, postID, author, i, e.Kind, e.Part, e.Anchor, e.Original, e.Proposed, e.Reason); err != nil {
				return err
			}
		}
	}
	// A draft or unpublished post shows the check's progress as its status; a failed check puts it back as it was.
	if out.state == "ready" {
		_, err = tx.ExecContext(ctx, `UPDATE posts SET status = 'ready' WHERE id = ? AND author_id = ? AND status = 'checking'`, postID, author)
	} else {
		_, err = tx.ExecContext(ctx, `UPDATE posts SET status = (SELECT prev_status FROM post_checks WHERE id = ?) WHERE id = ? AND author_id = ? AND status = 'checking'`, id, postID, author)
		if err == nil {
			err = unpinUnused(ctx, tx, postID)
		}
	}
	if err != nil {
		return err
	}
	return tx.Commit()
}

// unpinUnused lets the head version be edited in place again once no check that reads it is left (a failed, cancelled or timed
// out check does not need it frozen) and it is not the published one.
func unpinUnused(ctx context.Context, tx *sql.Tx, postID string) error {
	_, err := tx.ExecContext(ctx, `UPDATE post_versions SET pinned = 0 WHERE post_id = ? AND version = (SELECT latest_version FROM posts WHERE id = ?)
		AND version != (SELECT published_version FROM posts WHERE id = ?)
		AND NOT EXISTS (SELECT 1 FROM post_checks c WHERE c.post_id = ? AND c.version = post_versions.version AND c.state IN ('running','ready'))`, postID, postID, postID, postID)
	return err
}

// outOfDate is called inside a save: a check of an older version, running or finished, no longer describes the draft.
func outOfDate(ctx context.Context, tx *sql.Tx, author, postID, now string) error {
	res, err := tx.ExecContext(ctx, `UPDATE post_checks SET state = 'out_of_date', finished_at = ? WHERE post_id = ? AND author_id = ? AND state IN ('running','ready')
		AND version < (SELECT latest_version FROM posts WHERE id = ?)`, now, postID, author, postID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n > 0 {
		// The versions the edit left behind are ordinary history again: only the published one is kept, so a check does not
		// leave a frozen row per run.
		if _, err = tx.ExecContext(ctx, `DELETE FROM post_versions WHERE post_id = ? AND version < (SELECT latest_version FROM posts WHERE id = ?)
			AND version != (SELECT published_version FROM posts WHERE id = ?)`, postID, postID, postID); err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `UPDATE posts SET status = COALESCE((SELECT prev_status FROM post_checks WHERE post_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1), 'draft')
			WHERE id = ? AND author_id = ? AND status IN ('checking','ready')`, postID, postID, author)
	}
	return err
}

// ---- cancelling and deciding ----

// CancelCheck stops the post's running check. The row says cancelled at once; the run is stopped as well, best effort.
func (s *Service) CancelCheck(ctx context.Context, author, postID string) (*CheckView, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if _, err := loadPost(ctx, tx, author, postID); err != nil {
		return nil, err
	}
	var id string
	if err := tx.QueryRowContext(ctx, `SELECT id FROM post_checks WHERE post_id = ? AND author_id = ? AND state = 'running'`, postID, author).Scan(&id); errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNoCheck
	} else if err != nil {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE post_checks SET state = 'cancelled', finished_at = ? WHERE id = ? AND state = 'running'`, s.stamp(), id); err != nil {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE posts SET status = (SELECT prev_status FROM post_checks WHERE id = ?) WHERE id = ? AND author_id = ? AND status = 'checking'`, id, postID, author); err != nil {
		return nil, err
	}
	if err := unpinUnused(ctx, tx, postID); err != nil {
		return nil, err
	}
	view, err := readCheck(ctx, tx, `SELECT id, state, reason, notes, notices FROM post_checks WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	s.rt.mu.Lock()
	cancel, ok := s.rt.cancel[id]
	s.rt.mu.Unlock()
	if ok {
		cancel() // the worker stops the upstream run
	}
	return view, nil
}

// DecideBlock records the author's choice on one block of the current, finished check.
func (s *Service) DecideBlock(ctx context.Context, author, postID, blockID, decision string, ack bool) (*BlockView, error) {
	if decision != "accepted" && decision != "rejected" {
		return nil, ErrInvalid
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	cur, err := loadPost(ctx, tx, author, postID)
	if err != nil {
		return nil, err
	}
	var state, checkID string
	var version, needsAck int
	err = tx.QueryRowContext(ctx, `SELECT c.id, c.state, c.version, b.needs_ack FROM post_blocks b JOIN post_checks c ON c.id = b.check_id
		WHERE b.id = ? AND b.post_id = ? AND b.author_id = ? AND c.author_id = ?`, blockID, postID, author, author).Scan(&checkID, &state, &version, &needsAck)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	_ = version // a check no longer goes out of date when the draft changes: a block is found again by its anchor (anchors.go)
	_ = cur
	if state != "ready" {
		return nil, ErrStale
	}
	// Only the post's latest check can be decided on: what the author sees, and what is published, is that one.
	var latestID string
	if err := tx.QueryRowContext(ctx, `SELECT id FROM post_checks WHERE post_id = ? AND author_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1`, postID, author).Scan(&latestID); err != nil {
		return nil, err
	}
	if latestID != checkID {
		return nil, ErrSuperseded // a newer check exists (even one that did not finish): the author is looking at that one
	}
	if decision == "accepted" && needsAck == 1 && !ack {
		return nil, ErrNeedsAck
	}
	if _, err := tx.ExecContext(ctx, `UPDATE post_blocks SET decision = ? WHERE id = ? AND author_id = ?`, decision, blockID, author); err != nil {
		return nil, err
	}
	view, err := readCheck(ctx, tx, `SELECT id, state, reason, notes, notices FROM post_checks WHERE id = ? AND author_id = ?`, checkID, author)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	for i := range view.Blocks {
		if view.Blocks[i].ID == blockID {
			return &view.Blocks[i], nil
		}
	}
	return nil, ErrNotFound
}

// PublishEnriched publishes the head version with the blocks the author accepted. It needs a finished check of exactly that
// version; a block still undecided is left out, never published by default.
func (s *Service) PublishEnriched(ctx context.Context, author, postID string) (Post, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Post{}, err
	}
	defer tx.Rollback()
	cur, err := loadPost(ctx, tx, author, postID)
	if err != nil {
		return Post{}, err
	}
	if strings.TrimSpace(cur.Title) == "" || !ValidSlug(cur.Slug) {
		return Post{}, ErrInvalid
	}
	if cur.Takedown != nil {
		return Post{}, TakenDownError{Reason: cur.Takedown.Reason}
	}
	// The check the author sees and decides on is the post's newest. If that one did not finish, an older finished check is not
	// published behind its back.
	var checkID, checkState string
	var checkVersion int
	err = tx.QueryRowContext(ctx, `SELECT id, state, version FROM post_checks WHERE post_id = ? AND author_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1`,
		postID, author).Scan(&checkID, &checkState, &checkVersion)
	if errors.Is(err, sql.ErrNoRows) {
		return Post{}, ErrNoReadyCheck
	}
	if err != nil {
		return Post{}, err
	}
	_ = checkVersion // the check need not have read this exact version: its blocks are placed against the draft as it is now
	if checkState != "ready" {
		return Post{}, ErrNoReadyCheck
	}
	now := s.stamp()
	if _, err := tx.ExecContext(ctx, `UPDATE post_versions SET pinned = (version = ?) WHERE post_id = ?`, cur.LatestVersion, postID); err != nil {
		return Post{}, err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE posts SET status = 'published', published_version = latest_version,
		published_at = CASE WHEN published_at = '' THEN ? ELSE published_at END, updated_at = ? WHERE id = ? AND author_id = ?`, now, now, postID, author); err != nil {
		if isUnique(err) {
			return Post{}, ErrSlugTaken
		}
		return Post{}, err
	}
	for _, q := range []string{`DELETE FROM published_block_sources WHERE post_id = ?`, `DELETE FROM published_blocks WHERE post_id = ?`} {
		if _, err := tx.ExecContext(ctx, q, postID); err != nil {
			return Post{}, err
		}
	}
	rows, err := tx.QueryContext(ctx, `SELECT id, anchor, anchor_text, kind, markup, fallback FROM post_blocks WHERE check_id = ? AND post_id = ? AND author_id = ? AND decision = 'accepted' ORDER BY position`, checkID, postID, author)
	if err != nil {
		return Post{}, err
	}
	type acc struct {
		id, kind, markup, fallback, anchorText string
		anchor                                 int
	}
	var accepted []acc
	for rows.Next() {
		var a acc
		if err := rows.Scan(&a.id, &a.anchor, &a.anchorText, &a.kind, &a.markup, &a.fallback); err != nil {
			rows.Close()
			return Post{}, err
		}
		accepted = append(accepted, a)
	}
	rows.Close()
	// Each accepted block is placed against the draft as it is published, found again by its anchor; one whose part is gone is left out.
	anchors, err := partAnchors(cur.Doc)
	if err != nil {
		return Post{}, err
	}
	skipped, pos := 0, 0
	for _, a := range accepted {
		if a.anchorText != "" {
			if a.anchor = relocate(anchors, a.anchorText, a.anchor); a.anchor < 0 {
				skipped++
				continue
			}
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO published_blocks (post_id, version, position, anchor, kind, markup, fallback) VALUES (?,?,?,?,?,?,?)`,
			postID, cur.LatestVersion, pos, a.anchor, a.kind, a.markup, a.fallback); err != nil {
			return Post{}, err
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO published_block_sources (post_id, version, block, position, url, title, retrieved_at)
			SELECT ?, ?, ?, position, url, title, retrieved_at FROM block_sources WHERE block_id = ?`, postID, cur.LatestVersion, pos, a.id); err != nil {
			return Post{}, err
		}
		pos++
	}
	p, err := loadPost(ctx, tx, author, postID)
	if err != nil {
		return Post{}, err
	}
	p.SkippedBlocks = skipped
	return p, tx.Commit()
}

// currentAnchors are the anchors of the parts of the post's draft as it is now, for the check with this id; nil when the draft cannot be read.
func currentAnchors(ctx context.Context, q querier, checkID string) ([]string, error) {
	var doc string
	err := q.QueryRowContext(ctx, `SELECT v.doc FROM post_checks c JOIN posts p ON p.id = c.post_id AND p.author_id = c.author_id
		JOIN post_versions v ON v.post_id = p.id AND v.version = p.latest_version WHERE c.id = ?`, checkID).Scan(&doc)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	a, err := partAnchors([]byte(doc))
	if err != nil {
		return nil, nil
	}
	return a, nil
}
