package main

import (
	"errors"
	"regexp"
)

var (
	slugRE    = regexp.MustCompile(`^u_[a-z0-9]{8,32}$`)
	modelIDRE = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$`)
)

// ValidSlug reports whether s is a valid Antares tenant profile slug.
func ValidSlug(s string) bool {
	return slugRE.MatchString(s)
}

// ValidateSlug returns an error if slug is reserved or malformed.
func ValidateSlug(slug string) error {
	if slug == "default" {
		return errors.New("profile \"default\" is reserved")
	}
	if !ValidSlug(slug) {
		return errors.New("invalid profile name")
	}
	return nil
}

// ValidModelID reports whether s is empty (meaning default) or a valid model identifier.
func ValidModelID(s string) bool {
	return s == "" || modelIDRE.MatchString(s)
}
