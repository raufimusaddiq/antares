// Package publicnet holds the public-address-only validation and dialer shared by
// Antares' outbound fetchers. Nothing here trusts a name: the dial control checks
// the actual address a connection is about to use.
package publicnet

import (
	"errors"
	"net"
	"net/netip"
	"net/url"
	"strings"
	"syscall"
	"time"
)

// notPublic lists address space a public service never lives in, beyond what IsGlobalUnicast
// and IsPrivate exclude: the RFC 6890 special-purpose blocks that the standard predicates
// pass (carrier-grade NAT, IETF protocol assignments, benchmarking, reserved) and the IPv6
// forms that embed an IPv4 address.
var notPublic = func() []netip.Prefix {
	var out []netip.Prefix
	for _, p := range []string{
		"0.0.0.0/8", "100.64.0.0/10", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "198.18.0.0/15",
		"198.51.100.0/24", "203.0.113.0/24", "240.0.0.0/4", "255.255.255.255/32",
		"64:ff9b::/96", "64:ff9b:1::/48", "100::/64", "2001::/32", "2001:db8::/32", "2002::/16",
	} {
		out = append(out, netip.MustParsePrefix(p))
	}
	return out
}()

// PublicIP reports whether ip is an address a public service may be reached at: global
// unicast, not private, loopback or link-local, and outside every notPublic block.
func PublicIP(ip net.IP) bool {
	a, ok := netip.AddrFromSlice(ip)
	if !ok {
		return false
	}
	return publicNetIP(a)
}

func publicNetIP(a netip.Addr) bool {
	a = a.Unmap() // ::ffff:10.0.0.1 is 10.0.0.1
	if !a.IsGlobalUnicast() || a.IsPrivate() || a.IsLoopback() || a.IsLinkLocalUnicast() || a.IsUnspecified() {
		return false
	}
	for _, p := range notPublic {
		if p.Contains(a) {
			return false
		}
	}
	return true
}

// PublicAddr is the narrower public-address predicate used for blog source links
// (which a reader's browser opens, not Antares).
func PublicAddr(ip netip.Addr) bool {
	ip = ip.Unmap()
	if !ip.IsValid() || ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() ||
		ip.IsMulticast() || ip.IsUnspecified() || ip.IsInterfaceLocalMulticast() {
		return false
	}
	if ip.Is4() {
		b := ip.As4()
		if b[0] == 100 && b[1]&0xC0 == 64 { // 100.64.0.0/10, shared address space
			return false
		}
		if b[0] == 0 || b[0] >= 240 { // "this network", reserved and broadcast
			return false
		}
	}
	return true
}

func parseHTTPS(s string) (*url.URL, bool) {
	if len(s) == 0 || len(s) > 2048 || strings.TrimSpace(s) != s {
		return nil, false
	}
	u, err := url.Parse(s)
	if err != nil || u.Scheme != "https" || u.User != nil || u.Host == "" {
		return nil, false
	}
	if p := u.Port(); p != "" && p != "443" {
		return nil, false
	}
	return u, true
}

func publicHost(h string, strict bool) bool {
	h = strings.ToLower(strings.TrimSuffix(h, "."))
	if h == "" || h == "localhost" || strings.HasSuffix(h, ".localhost") || strings.HasSuffix(h, ".local") ||
		strings.HasSuffix(h, ".internal") || strings.HasSuffix(h, ".lan") || strings.HasSuffix(h, ".home") || strings.HasSuffix(h, ".invalid") {
		return false
	}
	if ip, err := netip.ParseAddr(h); err == nil {
		if strict {
			return publicNetIP(ip)
		}
		return PublicAddr(ip)
	}
	if net.ParseIP(h) != nil { // an odd spelling of an address (zone, mapped form)
		return false
	}
	// A bare name (no dot) cannot be a public site; an all-digit last label is an address spelled strangely (2130706433).
	i := strings.LastIndex(h, ".")
	if i < 0 {
		return false
	}
	tld := h[i+1:]
	if tld == "" || strings.Trim(tld, "0123456789") == "" {
		return false
	}
	return true
}

// PublicHost reports whether h is a public-looking host name or a public literal address
// under the blog source-link rules.
func PublicHost(h string) bool { return publicHost(h, false) }

// PublicHTTPS reports whether s is an https address with a public host: no user or password,
// no port other than 443, not localhost, not a name that cannot resolve publicly, and not an
// IP address in a private, loopback, link-local, unspecified or shared range.
func PublicHTTPS(s string) bool {
	u, ok := parseHTTPS(s)
	return ok && publicHost(u.Hostname(), false)
}

// FetchURL reports whether s is allowed as an outbound fetch target: the PublicHTTPS shape
// plus the stricter address-space check used at dial time. Names are still resolved and
// checked again at dial time.
func FetchURL(s string) bool {
	u, ok := parseHTTPS(s)
	return ok && publicHost(u.Hostname(), true)
}

// Control is a net.Dialer Control hook: it refuses any actual connection whose resolved
// address is not public, defeating DNS rebinding between validation and dial.
func Control(_, address string, _ syscall.RawConn) error {
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		return err
	}
	ip := net.ParseIP(host)
	if ip == nil || !PublicIP(ip) {
		return errors.New("publicnet: refusing to connect to a non-public address")
	}
	return nil
}

// Dialer is a public-address-only dialer with the given connect timeout.
func Dialer(timeout time.Duration) *net.Dialer {
	return &net.Dialer{Timeout: timeout, Control: Control}
}
