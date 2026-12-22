package main

import (
	"errors"
	"slices"
	"strings"
)

// offeredToolsets are the high-level capability groups an admin may grant to
// per-user Nouride containers. "exec" is kept off this list by default.
var offeredToolsets = []string{
	"web",
	"memory",
	"skills",
	"image_gen",
	"video_gen",
	"notes",
	"files",
	"cron",
}

var defaultAllowedToolsets = []string{
	"web",
	"memory",
	"skills",
	"image_gen",
	"video_gen",
	"notes",
	"files",
}

var floorDeniedTools = []string{"exec"}

// assistantHandedTools are held by every agent with a tool in Nouride 0.8.61, listed or not. 0.8.70
// adds them (with notes and schedule) to each list once, at its first start, and from then on
// honours the list, so a config written later must name them or the assistant loses them.
var assistantHandedTools = []string{"ask_agent", "attachment_read", "mission", "work", "persona", "skill_root"}

// ResolvedPolicy is the Nouride agent tool + MCP configuration derived from an
// allowed toolset list.
type ResolvedPolicy struct {
	AllowedToolsets []string
	NourideTools    []string
	MediaMCPOn      bool
	CronEnabled     bool
}

func ResolvePolicy(allowed []string) (ResolvedPolicy, error) {
	if len(allowed) == 0 {
		return ResolvedPolicy{}, errors.New("allowed toolsets must not be empty")
	}
	for i, name := range allowed {
		if slices.Contains(floorDeniedTools, name) {
			return ResolvedPolicy{}, errors.New("toolset " + name + " is denied for tenants")
		}
		if !slices.Contains(offeredToolsets, name) {
			return ResolvedPolicy{}, errors.New("toolset " + name + " is not offered to tenants")
		}
		if slices.Contains(allowed[:i], name) {
			return ResolvedPolicy{}, errors.New("toolset listed twice")
		}
	}

	tools := []string{}
	var mediaOn, cronOn bool
	add := func(names ...string) {
		for _, n := range names {
			if !slices.Contains(tools, n) {
				tools = append(tools, n)
			}
		}
	}
	for _, ts := range allowed {
		switch ts {
		case "web":
			add("web_search", "web_fetch")
		case "memory":
			add("memory_read", "memory_write", "memory_search", "person_record", "person_notes")
		case "notes":
			add("notes")
		case "files":
			add("read", "write", "edit", "grep")
		case "cron":
			add("schedule")
			cronOn = true
		case "image_gen", "video_gen":
			mediaOn = true
		case "skills":
			// Pooled skills are governed by Nouride's skill loader and skills.toml.
		}
	}
	return ResolvedPolicy{
		AllowedToolsets: slices.Clone(allowed),
		NourideTools:    tools,
		MediaMCPOn:      mediaOn,
		CronEnabled:     cronOn,
	}, nil
}

// BlogCheckTools returns the strict web-only tool allow-list for the isolated
// blog-check agent pack (never memory, media, files, cron, or exec).
func BlogCheckTools(pol ResolvedPolicy) []string {
	if slices.Contains(pol.AllowedToolsets, "web") {
		return []string{"web_search", "web_fetch"}
	}
	return []string{}
}

// PolicyFromEnv parses PROVISIONER_ALLOWED_TOOLSETS; empty means defaultAllowedToolsets.
func PolicyFromEnv(raw string) (ResolvedPolicy, error) {
	if raw == "" {
		return ResolvePolicy(defaultAllowedToolsets)
	}
	var allowed []string
	for _, part := range strings.Split(raw, ",") {
		if part = strings.TrimSpace(part); part != "" {
			allowed = append(allowed, part)
		}
	}
	return ResolvePolicy(allowed)
}
