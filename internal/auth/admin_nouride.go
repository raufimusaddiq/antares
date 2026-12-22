package auth

import (
	"context"
	"errors"
	"log"
	"net/http"
	"time"

	"github.com/raufimusaddiq/antares/internal/nouride"
	"github.com/raufimusaddiq/antares/internal/store"
)

type adminNourideStatusView struct {
	State           string                    `json:"state"` // OK, NOT_CONFIGURED, UNSUPPORTED, UNAVAILABLE
	PullTarget      string                    `json:"pullTarget,omitempty"`
	ActiveImage     string                    `json:"activeImage,omitempty"`
	ImageID         string                    `json:"imageId,omitempty"`
	Digest          string                    `json:"digest,omitempty"`
	CreatedAt       string                    `json:"createdAt,omitempty"`
	LatestDigest    string                    `json:"latestDigest,omitempty"`
	LatestCheckedAt string                    `json:"latestCheckedAt,omitempty"`
	UpdateAvailable *bool                     `json:"updateAvailable"`
	Containers      *nouride.ContainerSummary `json:"containers,omitempty"`
	Tenants         store.TenantCounts        `json:"tenants"`
	LastUpdate      *nouride.LastUpdate       `json:"lastUpdate,omitempty"`
}

type adminNourideUpdateView struct {
	PullTarget  string `json:"pullTarget"`
	ActiveImage string `json:"activeImage"`
	ImageID     string `json:"imageId"`
	Digest      string `json:"digest"`
	CreatedAt   string `json:"createdAt"`
	Updated     bool   `json:"updated"`
	Reverifying int    `json:"reverifying"`
}

func (a *Auth) adminNourideStatus(w http.ResponseWriter, r *http.Request) {
	tenants, err := store.TenantStatusCounts(r.Context(), a.db)
	if err != nil {
		log.Printf("auth: tenant status counts: %v", err)
		a.apiError(w, r, http.StatusInternalServerError, "INTERNAL", "Could not read tenant status")
		return
	}
	v := adminNourideStatusView{Tenants: tenants}
	if a.nourideUpdater == nil {
		v.State = "NOT_CONFIGURED"
		writeJSON(w, http.StatusOK, v)
		return
	}
	st, err := a.nourideUpdater.ImageStatus(r.Context())
	if err != nil {
		if errors.Is(err, nouride.ErrUnsupported) {
			v.State = "UNSUPPORTED"
		} else {
			log.Printf("auth: nouride image status: %v", err)
			v.State = "UNAVAILABLE"
		}
		writeJSON(w, http.StatusOK, v)
		return
	}
	v.State = "OK"
	v.PullTarget = st.PullTarget
	v.ActiveImage = st.ActiveImage
	v.ImageID = st.ImageID
	v.Digest = st.Digest
	v.CreatedAt = st.CreatedAt
	v.LatestDigest = st.LatestDigest
	v.LatestCheckedAt = st.LatestCheckedAt
	v.UpdateAvailable = st.UpdateAvailable
	v.Containers = &st.Containers
	v.LastUpdate = st.LastUpdate
	writeJSON(w, http.StatusOK, v)
}

func (a *Auth) adminNourideUpdate(w http.ResponseWriter, r *http.Request) {
	var body struct{}
	if !decodeBody(w, r, &body) {
		a.apiError(w, r, http.StatusBadRequest, "INVALID_REQUEST", "This action takes no body")
		return
	}
	if a.nourideUpdater == nil {
		a.apiError(w, r, http.StatusServiceUnavailable, "PROVISIONER_UNAVAILABLE", "Provisioner is not configured")
		return
	}
	actor, _ := UserFrom(r.Context())
	reqID := newRequestID()

	pctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), nouride.PullTimeout)
	defer cancel()
	res, err := a.nourideUpdater.PullImage(pctx)
	if err != nil {
		outcome := "failed"
		if errors.Is(err, nouride.ErrUnsupported) {
			outcome = "unsupported"
		}
		rctx, rcancel := context.WithTimeout(context.WithoutCancel(r.Context()), 10*time.Second)
		_ = store.Audit(rctx, a.db, actor.ID, "nouride.update", "global", "global", outcome, reqID, a.now())
		rcancel()
		if errors.Is(err, nouride.ErrUnsupported) {
			a.apiError(w, r, http.StatusNotImplemented, "UPDATE_UNSUPPORTED", "The host provisioner does not support image updates yet")
			return
		}
		if errors.Is(err, nouride.ErrCheckFailed) {
			a.apiError(w, r, http.StatusBadGateway, "IMAGE_REJECTED", "The new Nouride image failed its compatibility check. Nothing was changed.")
			return
		}
		log.Printf("auth: nouride image pull: %v", err)
		a.apiError(w, r, http.StatusBadGateway, "PROVISIONER_FAILED", "Could not pull the latest Nouride image")
		return
	}

	wctx, wcancel := context.WithTimeout(context.WithoutCancel(r.Context()), 15*time.Second)
	defer wcancel()
	ids, err := store.RequeueAllTenantsForUpdate(wctx, a.db, actor.ID, reqID, a.now())
	if err != nil {
		// The host already activated the image; record that the rollout failed even though the requeue transaction rolled back.
		rctx, rcancel := context.WithTimeout(context.WithoutCancel(r.Context()), 10*time.Second)
		_ = store.Audit(rctx, a.db, actor.ID, "nouride.update", "global", "global", "failed", reqID, a.now())
		rcancel()
		log.Printf("auth: nouride update activated %s but requeue failed: %v", res.ActiveImage, err)
		a.apiError(w, r, http.StatusBadGateway, "ROLLOUT_FAILED", "The new runtime image is active, but tenants could not be requeued. Retry to finish the rollout.")
		return
	}
	if a.tenants != nil {
		for _, id := range ids {
			a.tenants.Kick(id)
		}
	}
	writeJSON(w, http.StatusOK, adminNourideUpdateView{
		PullTarget:  res.PullTarget,
		ActiveImage: res.ActiveImage,
		ImageID:     res.ImageID,
		Digest:      res.Digest,
		CreatedAt:   res.CreatedAt,
		Updated:     res.Updated,
		Reverifying: len(ids),
	})
}
