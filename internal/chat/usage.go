package chat

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/raufimusaddiq/antares/internal/nouride"
	"github.com/raufimusaddiq/antares/internal/store"
)

// Token budget. There is none unless the user sets one (PUT /api/me/budget): no
// default, no constant. The limit is per user: admission sums the reported
// input+output tokens of all the user's chats, so a new chat does not reset it (the
// ticket and PRD §24 model the budget per user). It is a lifetime total with no reset
// window; Hermes' input already includes cache reads, so it caps tokens, not spend.
// The user can raise or clear it at any time to continue.
const (
	minTokenBudget int64 = 10_000
	maxTokenBudget int64 = 1_000_000_000
	budgetBasis          = "input + output tokens reported across all your chats; input includes cache reads"
)

type usageView struct {
	ChatID string `json:"chatId"`
	// Tokens is null when no finished run reported any. Hermes reports per-run
	// totals summed over its model calls, not the size of what the model carries.
	Tokens *tokensView `json:"tokens"`
	Runs   struct {
		Finished int `json:"finished"`
		Reported int `json:"reported"`
	} `json:"runs"`
	// Context keeps three things apart (issue #165): Tokens above is lifetime use summed over replies;
	// WindowTokens is the size the provider publishes for the last model; occupancy is how much of that
	// window the conversation fills now. Hermes reports the first two and not the third (its sessions and
	// run terminals carry cumulative input/output only), so Occupancy is UNKNOWN and CarriedTokens null:
	// never 0, never estimated from the lifetime total.
	Context struct {
		WindowTokens  *int64 `json:"windowTokens"`  // the provider's published size for the last model; null if unknown
		Occupancy     string `json:"occupancy"`     // UNKNOWN; REPORTED only when an upstream field says how full the window is
		CarriedTokens *int64 `json:"carriedTokens"` // set only when Occupancy is REPORTED
	} `json:"context"`
	// Budget: LimitTokens is null when the user set none. UsedTokens is null while no
	// finished reply reported usage: unknown, not zero. Enforced is true only when a
	// limit is set and usage is known; otherwise the limit, if any, is not being applied.
	Budget struct {
		Scope       string `json:"scope"` // what the limit and usedTokens count: all of the user's chats
		LimitTokens *int64 `json:"limitTokens"`
		UsedTokens  *int64 `json:"usedTokens"`
		UsageKnown  bool   `json:"usageKnown"`
		Enforced    bool   `json:"enforced"`
		Reached     bool   `json:"reached"`
		Basis       string `json:"basis"`
		AtLimit     string `json:"atLimit"`
	} `json:"budget"`
	// Spending is the user's estimated spend today and this month against their money limits (#152).
	Spending *spendingView `json:"spending"`
	// Turns is per-reply usage for the chat's newest finished runs, oldest first.
	// Tokens is null for a reply that reported none.
	Turns          []turnView `json:"turns"`
	TurnsTruncated bool       `json:"turnsTruncated"`
}

type turnView struct {
	RunID  string      `json:"runId"`
	Status string      `json:"status"`
	Model  string      `json:"model,omitempty"`
	Tokens *tokensView `json:"tokens"`
}

type tokensView struct {
	Input      int64 `json:"input"`
	Output     int64 `json:"output"`
	CacheRead  int64 `json:"cacheRead"`
	CacheWrite int64 `json:"cacheWrite"`
	Total      int64 `json:"total"`
}

const atLimit = "new messages are refused until the limit is raised or removed; a reply already running finishes"

func buildUsage(chatID string, cu store.ChatUsage, limit, userUsed int64, userKnown bool, window *int64) usageView {
	var v usageView
	v.Context.Occupancy = "UNKNOWN"
	v.Context.WindowTokens = window
	v.ChatID = chatID
	v.Runs.Finished, v.Runs.Reported = cu.Finished, cu.Reported
	v.Budget.Basis, v.Budget.AtLimit, v.Budget.Scope = budgetBasis, atLimit, "all your chats"
	if limit > 0 {
		v.Budget.LimitTokens = &limit
	}
	// The budget is the user's, across chats; it does not depend on this chat having usage.
	if userKnown {
		v.Budget.UsedTokens, v.Budget.UsageKnown = &userUsed, true
		if limit > 0 {
			v.Budget.Enforced = true
			v.Budget.Reached = userUsed >= limit
		}
	}
	v.Turns, v.TurnsTruncated = []turnView{}, cu.TurnsTruncated
	for _, t := range cu.Turns {
		tv := turnView{RunID: t.RunID, Status: t.Status, Model: t.Model}
		if t.Reported {
			tv.Tokens = &tokensView{Input: t.Input, Output: t.Output, CacheRead: t.CacheRead, CacheWrite: t.CacheWrite, Total: t.Input + t.Output}
		}
		v.Turns = append(v.Turns, tv)
	}
	if cu.Reported == 0 {
		return v
	}
	var t tokensView
	for _, m := range cu.ByModel {
		t.Input += m.Input
		t.Output += m.Output
		t.CacheRead += m.CacheRead
		t.CacheWrite += m.CacheWrite
	}
	t.Total = t.Input + t.Output
	v.Tokens = &t
	return v
}

func (s *Service) chatUsage(w http.ResponseWriter, r *http.Request) {
	uid, _ := user(r)
	chatID, ok := pathID(r, "chatId")
	if !ok {
		notFound(w)
		return
	}
	if _, err := store.GetChat(r.Context(), s.db, uid, chatID); errors.Is(err, store.ErrNoChat) {
		notFound(w)
		return
	} else if err != nil {
		internalError(w, "get chat", err)
		return
	}
	cu, err := store.GetChatUsage(r.Context(), s.db, uid, chatID)
	if err != nil {
		internalError(w, "chat usage", err)
		return
	}
	limit, err := store.TokenBudget(r.Context(), s.db, uid)
	if err != nil {
		internalError(w, "token budget", err)
		return
	}
	used, known, err := store.UserReportedTokens(r.Context(), s.db, uid)
	if err != nil {
		internalError(w, "user usage", err)
		return
	}
	var window *int64
	if cu.LastModel != "" && s.kenari != nil {
		if m, found, err := s.kenari.Get(r.Context(), cu.LastModel); err == nil && found && m.ContextLength != nil && *m.ContextLength > 0 {
			w := int64(*m.ContextLength)
			window = &w
		}
	}
	v := buildUsage(chatID, cu, limit, used, known, window)
	sp, err := s.spending(r.Context(), uid)
	if err != nil {
		internalError(w, "spending", err)
		return
	}
	v.Spending = &sp
	writeJSON(w, http.StatusOK, v)
}

// recordUsage stores what Hermes reported for a finished run. Nothing reported
// stores nothing: the run stays "unknown", it is not recorded as zero.
func (s *Service) recordUsage(userID, runID string, u *nouride.Usage) {
	if u == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(s.base), 10*time.Second)
	defer cancel()
	if err := store.RecordRunUsage(ctx, s.db, userID, runID, store.RunUsage{Input: u.Input, Output: u.Output, CacheRead: u.CacheRead, CacheWrite: u.CacheWrite, Model: u.Model}); err != nil {
		log.Printf("chat: run %s: could not record usage: %v", runID, err)
		return
	}
	// The model is an upstream string, so it is not logged: it is stored with the run and shown to its owner.
	log.Printf("run usage run=%s input_tokens=%d output_tokens=%d cache_read_tokens=%d", runID, u.Input, u.Output, u.CacheRead)
}

type budgetView struct {
	LimitTokens *int64 `json:"limitTokens"` // null: no limit (the default)
	Scope       string `json:"scope"`
	Basis       string `json:"basis"`
	Min         int64  `json:"minTokens"`
	Max         int64  `json:"maxTokens"`
}

func budgetOf(limit int64) budgetView {
	v := budgetView{Scope: "all your chats", Basis: budgetBasis, Min: minTokenBudget, Max: maxTokenBudget}
	if limit > 0 {
		v.LimitTokens = &limit
	}
	return v
}

func (s *Service) getBudget(w http.ResponseWriter, r *http.Request) {
	uid, _ := user(r)
	limit, err := store.TokenBudget(r.Context(), s.db, uid)
	if err != nil {
		internalError(w, "token budget", err)
		return
	}
	writeJSON(w, http.StatusOK, budgetOf(limit))
}

// putBudget sets or clears the caller's own limit. Only that: the account is the
// session's, and a body naming anything else is refused by decode.
func (s *Service) putBudget(w http.ResponseWriter, r *http.Request) {
	uid, _ := user(r)
	// limitTokens must be present: null clears the limit, an integer in range sets it,
	// anything else (absent, a string, a fraction, out of range) is refused and changes nothing.
	var in struct {
		LimitTokens json.RawMessage `json:"limitTokens"`
	}
	if !decode(w, r, &in) {
		return
	}
	var limit int64
	switch raw := strings.TrimSpace(string(in.LimitTokens)); {
	case raw == "null":
	case raw == "":
		apiError(w, http.StatusBadRequest, "INVALID_REQUEST", "limitTokens is required: a whole number of tokens, or null for no limit")
		return
	default:
		n, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || n < minTokenBudget || n > maxTokenBudget {
			apiError(w, http.StatusBadRequest, "INVALID_REQUEST", "limitTokens must be null (no limit) or a whole number between 10,000 and 1,000,000,000")
			return
		}
		limit = n
	}
	if err := store.SetTokenBudget(r.Context(), s.db, uid, limit, s.now()); err != nil {
		internalError(w, "set token budget", err)
		return
	}
	writeJSON(w, http.StatusOK, budgetOf(limit))
}
