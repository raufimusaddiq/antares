package main

import (
	"errors"
	"fmt"
	"log"
	"time"
)

// SpendLimitError reports that a job would take a tenant past its daily rupiah limit.
type SpendLimitError struct{ Cost, Spent, Limit int64 }

func (e *SpendLimitError) Error() string {
	return fmt.Sprintf("This would cost about %s, which goes over today's media spending limit of %s (used so far: %s). The limit resets at 00:00 UTC.",
		formatIDR(e.Cost), formatIDR(e.Limit), formatIDR(e.Spent))
}

// mediaCharge follows one job from reservation to charge. A tenant can run an image and a video at once, so the
// reservation keeps the two from passing the limit together. Its methods are called from the job's goroutine only.
type mediaCharge struct {
	s          *Store
	slug, kind string
	day        string
	cost       int64 // micro-IDR; 0 when the price is not known
	reserved   bool
	accepted   bool
	refunded   bool
}

// ReserveCharge checks the rupiah limit before the provider is called. For an image, an unknown price is not free: it
// is left to the count limit, because there is no amount to add up.
func (s *Store) ReserveCharge(slug, kind string, cost int64, known bool) (*mediaCharge, error) {
	if !ValidSlug(slug) || cost < 0 {
		return nil, errors.New("invalid media charge")
	}
	if !known {
		cost = 0
	}
	s.limitMu.Lock()
	defer s.limitMu.Unlock()
	u, err := s.readUsage(slug)
	if err != nil {
		return nil, err
	}
	limit := s.dailyIDR * microPerIDR
	if spent := u.SpentMicroIDR + s.pending[slug]; limit > 0 && cost > 0 && spent+cost > limit {
		return nil, &SpendLimitError{Cost: cost, Spent: spent, Limit: limit}
	}
	s.pending[slug] += cost
	return &mediaCharge{s: s, slug: slug, kind: kind, cost: cost, reserved: true}, nil
}

func (c *mediaCharge) dropReservation() {
	if !c.reserved {
		return
	}
	c.reserved = false
	if c.s.pending[c.slug] -= c.cost; c.s.pending[c.slug] <= 0 {
		delete(c.s.pending, c.slug)
	}
}

// Release ends a reservation that was never accepted; after Accept it does nothing.
func (c *mediaCharge) Release() {
	c.s.limitMu.Lock()
	defer c.s.limitMu.Unlock()
	c.dropReservation()
}

// Accept counts the job once the provider took it. A failed write is logged, not returned: the job is already paid for,
// so its result is still delivered.
func (c *mediaCharge) Accept() {
	c.s.limitMu.Lock()
	defer c.s.limitMu.Unlock()
	if c.accepted {
		return
	}
	c.accepted = true
	c.dropReservation()
	c.day = c.apply(1, "")
}

// Refund takes back a job the provider reported as failed or expired, which it does not charge for.
func (c *mediaCharge) Refund() {
	c.s.limitMu.Lock()
	defer c.s.limitMu.Unlock()
	if !c.accepted || c.refunded {
		return
	}
	c.refunded = true
	if c.day == "" { // it was never counted
		return
	}
	c.apply(-1, c.day)
}

// apply adds or takes back this job and returns the UTC day it was written to. With onlyDay set, another day's counters
// are left alone.
func (c *mediaCharge) apply(sign int, onlyDay string) string {
	u, err := c.s.readUsage(c.slug)
	if err == nil {
		if onlyDay != "" && u.Day != onlyDay {
			return ""
		}
		if c.kind == "video" {
			u.Videos = max(0, u.Videos+sign)
		} else {
			u.Images = max(0, u.Images+sign)
		}
		u.SpentMicroIDR = max(0, u.SpentMicroIDR+int64(sign)*c.cost)
		err = c.s.writeUsage(c.slug, u)
	}
	if err != nil {
		log.Printf("media usage tenant=%s kind=%s could not be recorded", c.slug, c.kind)
		return ""
	}
	return u.Day
}

// utcDay is the day usage is counted under.
func utcDay() string { return time.Now().UTC().Format("2006-01-02") }
