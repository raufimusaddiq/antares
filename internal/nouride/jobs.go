package nouride

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/raufimusaddiq/antares/internal/redact"
)

type JobRun struct {
	ID         string  `json:"id"`
	StartedAt  string  `json:"startedAt"`
	FinishedAt *string `json:"finishedAt"`
	Status     string  `json:"status"`
	Result     string  `json:"result,omitempty"`
}

type Job struct {
	ID              string      `json:"id"`
	Name            string      `json:"name"`
	Prompt          string      `json:"prompt"`
	Schedule        JobSchedule `json:"schedule"`
	ScheduleDisplay string      `json:"schedule_display"`
	Enabled         bool        `json:"enabled"`
	State           string      `json:"state"`
	NextRunAt       *string     `json:"next_run_at"`
	LastRunAt       *string     `json:"last_run_at"`
	LastStatus      *string     `json:"last_status"`
	Deliver         string      `json:"deliver"`
	LatestExecution *struct {
		Status string `json:"status"`
	} `json:"latest_execution"`
}

func (j Job) Running() bool {
	return j.LatestExecution != nil && (j.LatestExecution.Status == "claimed" || j.LatestExecution.Status == "running")
}

func (j Job) Settled() bool {
	return j.LatestExecution == nil || j.LatestExecution.Status == "completed" || j.LatestExecution.Status == "failed"
}

type JobSchedule struct {
	Kind    string `json:"kind"`
	Minutes int    `json:"minutes"`
	Expr    string `json:"expr"`
}

var (
	ErrJobGone    = errors.New("nouride: job not found")
	ErrJobRefused = errors.New("nouride: job refused")
	jobIDRE       = regexp.MustCompile(`^[A-Za-z0-9_-]{4,64}$`)
)

func ValidJobID(s string) bool { return jobIDRE.MatchString(s) }

type rawJob struct {
	ID      string `json:"id"`
	AgentID string `json:"agentId"`
	Name    string `json:"name"`
	Enabled *bool  `json:"enabled"`
	Trigger struct {
		Kind    string `json:"kind"`
		EveryMs int64  `json:"everyMs"`
		Expr    string `json:"expr"`
		At      int64  `json:"at"`
	} `json:"trigger"`
	Payload struct {
		Kind    string `json:"kind"`
		Message string `json:"message"`
		Text    string `json:"text"`
	} `json:"payload"`
	NextRunAt  *int64 `json:"nextRunAt"`
	LastRunAt  *int64 `json:"lastRunAt"`
	LastStatus string `json:"lastStatus"`
	Describes  string `json:"describes"`
}

func (rj rawJob) toJob() Job {
	enabled := rj.Enabled != nil && *rj.Enabled
	j := Job{
		ID:              rj.ID,
		Name:            rj.Name,
		Prompt:          rj.Payload.Message,
		Enabled:         enabled,
		ScheduleDisplay: rj.Describes,
		Deliver:         "local",
	}
	if j.Prompt == "" {
		j.Prompt = rj.Payload.Text
	}
	if enabled {
		j.State = "enabled"
	} else {
		j.State = "paused"
	}
	switch rj.Trigger.Kind {
	case "every":
		j.Schedule = JobSchedule{Kind: "interval", Minutes: int(rj.Trigger.EveryMs / 60000)}
	case "cron":
		j.Schedule = JobSchedule{Kind: "cron", Expr: rj.Trigger.Expr}
	case "at":
		j.Schedule = JobSchedule{Kind: "once"}
	default:
		j.Schedule = JobSchedule{Kind: rj.Trigger.Kind}
	}
	if rj.NextRunAt != nil && *rj.NextRunAt > 0 {
		s := time.UnixMilli(*rj.NextRunAt).UTC().Format(time.RFC3339)
		j.NextRunAt = &s
	}
	if rj.LastRunAt != nil && *rj.LastRunAt > 0 {
		s := time.UnixMilli(*rj.LastRunAt).UTC().Format(time.RFC3339)
		j.LastRunAt = &s
	}
	if rj.LastStatus != "" {
		s := rj.LastStatus
		j.LastStatus = &s
		j.LatestExecution = &struct {
			Status string `json:"status"`
		}{Status: s}
	}
	return j
}

func (c *Client) ListJobs(ctx context.Context, b Binding) ([]Job, error) {
	var out struct {
		Jobs []rawJob `json:"jobs"`
	}
	if err := c.jobCall(ctx, b, http.MethodGet, "/api/control/cron?all=1", nil, &out); err != nil {
		return nil, err
	}
	if out.Jobs == nil {
		return nil, fail(CodeBackendUnavailable)
	}
	jobs := make([]Job, 0, len(out.Jobs))
	for _, rj := range out.Jobs {
		if !ValidJobID(rj.ID) || rj.Enabled == nil {
			return nil, fail(CodeBackendUnavailable)
		}
		jobs = append(jobs, rj.toJob())
	}
	return jobs, nil
}

// CreateJob creates a scheduled agentTurn job on Nouride and pauses it immediately
// so callers can inspect the parsed schedule before resuming.
func (c *Client) CreateJob(ctx context.Context, b Binding, name, schedule, prompt string) (Job, error) {
	body := map[string]any{
		"name":    name,
		"agentId": defaultAgentID,
		"payload": map[string]any{"kind": "agentTurn", "message": prompt},
		"target":  map[string]any{"gatewayId": defaultGatewayID, "chatId": "cron-local"},
	}
	sched := strings.TrimSpace(schedule)
	switch {
	case len(strings.Fields(sched)) == 5:
		body["cron"] = sched
	case strings.HasPrefix(sched, "every "):
		body["every"] = strings.TrimSpace(strings.TrimPrefix(sched, "every "))
	case isDurationExpr(sched):
		body["every"] = sched
	case strings.Contains(sched, "T") || strings.HasPrefix(sched, "20"):
		body["at"] = sched
	default:
		// Let Nouride validate/refuse unknown expressions cleanly.
		body["cron"] = sched
	}

	created, err := c.jobOne(ctx, b, http.MethodPost, "/api/control/cron", body)
	if err != nil {
		return Job{}, err
	}
	paused, perr := c.JobAction(ctx, b, created.ID, "pause")
	if perr == nil {
		return paused, nil
	}
	return created, nil
}

func isDurationExpr(s string) bool {
	if len(s) < 2 {
		return false
	}
	unit := s[len(s)-1]
	if unit != 'm' && unit != 'h' && unit != 'd' && unit != 's' {
		return false
	}
	n, err := strconv.Atoi(s[:len(s)-1])
	return err == nil && n > 0
}

func (c *Client) GetJob(ctx context.Context, b Binding, id string) (Job, error) {
	return c.jobOne(ctx, b, http.MethodGet, "/api/control/cron/"+url.PathEscape(id), nil)
}

func (c *Client) ListJobRuns(ctx context.Context, b Binding, id string) ([]JobRun, error) {
	if !ValidJobID(id) {
		return nil, ErrJobGone
	}
	var out struct {
		Runs []struct {
			ID         string `json:"id"`
			StartedAt  int64  `json:"startedAt"`
			FinishedAt *int64 `json:"finishedAt"`
			Status     string `json:"status"`
			Result     string `json:"result"`
		} `json:"runs"`
	}
	if err := c.jobCall(ctx, b, http.MethodGet, "/api/control/cron/"+url.PathEscape(id), nil, &out); err != nil {
		return nil, err
	}
	runs := make([]JobRun, 0, len(out.Runs))
	for _, r := range out.Runs {
		if len(runs) >= 50 {
			break
		}
		var started string
		if r.StartedAt > 0 {
			started = time.UnixMilli(r.StartedAt).UTC().Format(time.RFC3339)
		}
		var finished *string
		if r.FinishedAt != nil && *r.FinishedAt > 0 {
			s := time.UnixMilli(*r.FinishedAt).UTC().Format(time.RFC3339)
			finished = &s
		}
		runs = append(runs, JobRun{
			ID:         clip(r.ID, 64),
			StartedAt:  started,
			FinishedAt: finished,
			Status:     clip(r.Status, 32),
			Result:     clip(redact.Clean(r.Result), 2000),
		})
	}
	return runs, nil
}

func (c *Client) JobAction(ctx context.Context, b Binding, id, action string) (Job, error) {
	switch action {
	case "pause", "resume", "run":
	default:
		return Job{}, fail(CodeCapabilityNA)
	}
	if !ValidJobID(id) {
		return Job{}, ErrJobGone
	}
	var res map[string]json.RawMessage
	if err := c.jobCall(ctx, b, http.MethodPost, "/api/control/cron/"+url.PathEscape(id)+"/"+action, map[string]any{}, &res); err != nil {
		return Job{}, err
	}
	if raw, ok := res["job"]; ok {
		var rj rawJob
		if json.Unmarshal(raw, &rj) == nil && ValidJobID(rj.ID) {
			return rj.toJob(), nil
		}
	}
	return c.GetJob(ctx, b, id)
}

func (c *Client) DeleteJob(ctx context.Context, b Binding, id string) error {
	if !ValidJobID(id) {
		return ErrJobGone
	}
	return c.jobCall(ctx, b, http.MethodDelete, "/api/control/cron/"+url.PathEscape(id), nil, &struct{}{})
}

func (c *Client) jobOne(ctx context.Context, b Binding, method, path string, body any) (Job, error) {
	var out struct {
		Job rawJob `json:"job"`
	}
	if err := c.jobCall(ctx, b, method, path, body, &out); err != nil {
		return Job{}, err
	}
	if !ValidJobID(out.Job.ID) || out.Job.Enabled == nil {
		return Job{}, fail(CodeBackendUnavailable)
	}
	return out.Job.toJob(), nil
}

func (c *Client) jobCall(ctx context.Context, b Binding, method, path string, body, v any) error {
	if strings.HasPrefix(path, "/api/control/cron/") {
		id := strings.SplitN(strings.TrimPrefix(path, "/api/control/cron/"), "/", 2)[0]
		if !ValidJobID(id) {
			return ErrJobGone
		}
	}
	var rd io.Reader
	ct := ""
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return fail(CodeBackendUnavailable)
		}
		rd = bytes.NewReader(raw)
		ct = "application/json"
	}
	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	resp, err := c.send(cctx, b, method, path, nil, rd, ct)
	if err != nil {
		return err
	}
	switch {
	case resp.StatusCode >= 200 && resp.StatusCode < 300:
		return readJSON(resp, v, maxAPIResponse)
	case resp.StatusCode == http.StatusNotFound:
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		if strings.Contains(string(raw), "no such job") {
			return ErrJobGone
		}
		return fail(CodeCapabilityNA)
	case resp.StatusCode == http.StatusBadRequest:
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		return ErrJobRefused
	default:
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		return statusError(resp.StatusCode)
	}
}
