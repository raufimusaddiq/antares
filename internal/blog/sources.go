package blog

import (
	"net/netip"
	"strings"
	"time"

	"github.com/raufimusaddiq/antares/internal/publicnet"
)

// A source is an address the assistant says it used. It is shown to the author and, in a block's text, to readers, so it
// has to be one a reader's browser can safely be sent to: https, no login in it, a public host. Antares never fetches it.

// PublicHTTPS reports whether s is an https address with a public host: no user or password, no port other than 443,
// not localhost, not a name that cannot resolve publicly, and not an IP address in a private, loopback, link-local,
// unspecified or shared range. (Names are not resolved here, so a name that points at a private address is not caught:
// the browser, not Antares, follows the link.)
func PublicHTTPS(s string) bool { return publicnet.PublicHTTPS(s) }

func publicHost(h string) bool { return publicnet.PublicHost(h) }

func publicIP(ip netip.Addr) bool { return publicnet.PublicAddr(ip) }

// Source is one cited address of a block.
type Source struct {
	URL         string `json:"url"`
	Title       string `json:"title"`
	RetrievedAt string `json:"retrievedAt"`
	// Verified is never set by this code: the run's events do not expose what a search returned (research R4), so there is
	// nothing to check an address against. It stays in the model for a Hermes that does.
	Verified bool `json:"verified"`
}

const maxSourceTitle = 200

// cleanSource returns the source as it will be kept, or false if it cannot be: not a public https address, no title
// worth showing, or a retrieval date that is not a date.
func cleanSource(s Source, today time.Time) (Source, bool) {
	if !PublicHTTPS(s.URL) {
		return Source{}, false
	}
	// Refused, never trimmed or repaired: a title that does not fit is not the title the assistant meant.
	title := collapseSpace(s.Title)
	if title == "" || len([]rune(title)) > maxSourceTitle || !isPlainText(title) {
		return Source{}, false
	}
	d, err := time.Parse("2006-01-02", s.RetrievedAt)
	if err != nil || d.After(today.AddDate(0, 0, 1)) || d.Before(today.AddDate(-5, 0, 0)) {
		return Source{}, false
	}
	return Source{URL: s.URL, Title: title, RetrievedAt: s.RetrievedAt}, true
}

func collapseSpace(s string) string { return strings.Join(strings.Fields(s), " ") }
