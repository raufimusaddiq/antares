import { useCallback, useEffect, useRef, useState } from "react";
import { describeAdminCode, isForbidden, type AdminResult } from "./adminApi";
import type { Load } from "./adminLoad";
import { getRuntimeStatus, triggerRuntimeUpdate, type RuntimeStatus, type RuntimeUpdateResult } from "./adminRuntimeApi";

function shortRef(s: string): string {
  if (!s) return "—";
  const at = s.indexOf("@sha256:");
  if (at >= 0) return `${s.slice(0, at)}@${s.slice(at + 1, at + 20)}…`;
  if (s.startsWith("sha256:") && s.length > 20) return `${s.slice(0, 19)}…`;
  return s;
}

function shortDate(iso: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

const UPDATE_REASON_TEXT: Record<string, string> = {
  pull_failed: "the new image could not be downloaded",
  inspect_failed: "the new image could not be read",
  check_failed: "the new version did not pass its check, so nothing was changed",
  check_unfinished: "the check of the new version ran out of time, so nothing was changed",
  copy_failed: "an account's data could not be copied first, so it stayed on the old version",
  tenant_kept_old: "an account could not start on the new version and stayed on the old one",
};

function updateReasonText(outcome: string, reason: string): string {
  return (Object.hasOwn(UPDATE_REASON_TEXT, reason) ? UPDATE_REASON_TEXT[reason] : undefined) ?? (outcome === "ok" ? "the update completed" : "the reason was not recorded");
}

const OWN_UPDATE_RETRY_MS = 5000;
const OWN_UPDATE_RETRY_LIMIT_MS = 5 * 60 * 1000;

/** Loads the runtime status. After an update, the admin's own account may be requeued too: a
 * 409 TENANT_NOT_READY keeps the current card and retries every 5 s for up to 5 min, then shows
 * the normal failure. Any other failure behaves as a normal load. */
export function useRuntimeStatus() {
  const [state, setState] = useState<Load<RuntimeStatus>>({ kind: "loading" });
  const [ownUpdating, setOwnUpdating] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [seq, setSeq] = useState(0);
  const afterUpdate = useRef(false);
  const reload = useCallback((afterOwnUpdate = false) => {
    afterUpdate.current = afterOwnUpdate;
    if (!afterOwnUpdate) setRefreshing(true);
    setSeq((n) => n + 1);
  }, []);
  useEffect(() => {
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const startedAt = Date.now();
    if (!afterUpdate.current) setState((s) => (s.kind === "ready" ? s : { kind: "loading" }));
    const fetchOnce = () => {
      void getRuntimeStatus(ctl.signal).then((r) => {
        if (ctl.signal.aborted) return;
        if (r.ok) {
          afterUpdate.current = false;
          setOwnUpdating(false);
          setRefreshing(false);
          setState({ kind: "ready", value: r.value });
          return;
        }
        if (isForbidden(r)) {
          afterUpdate.current = false;
          setOwnUpdating(false);
          setRefreshing(false);
          setState({ kind: "forbidden" });
          return;
        }
        if (afterUpdate.current && r.code === "TENANT_NOT_READY" && r.status === 409 && Date.now() - startedAt < OWN_UPDATE_RETRY_LIMIT_MS) {
          setOwnUpdating(true);
          timer = setTimeout(fetchOnce, OWN_UPDATE_RETRY_MS);
          return;
        }
        afterUpdate.current = false;
        setOwnUpdating(false);
        setRefreshing(false);
        setState({ kind: "error", message: describeAdminCode(r.code, r.status) });
      });
    };
    fetchOnce();
    return () => {
      ctl.abort();
      if (timer) clearTimeout(timer);
    };
  }, [seq]);
  return { state, ownUpdating, refreshing, reload };
}

export function RuntimeUpdateCard({
  status,
  onRefresh,
  onUpdateSuccess,
  ownUpdating = false,
  refreshing = false,
  trigger = triggerRuntimeUpdate,
}: {
  status: RuntimeStatus;
  onRefresh: () => void;
  onUpdateSuccess?: () => void;
  ownUpdating?: boolean;
  refreshing?: boolean;
  trigger?: () => Promise<AdminResult<RuntimeUpdateResult>>;
}) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const runUpdate = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    const r = await trigger();
    setBusy(false);
    if (!r.ok) {
      setError(describeAdminCode(r.code, r.status));
      onRefresh();
      return;
    }
    const n = r.value.reverifying;
    const who = n === 1 ? "1 account is" : `${n} accounts are`;
    setNotice(
      r.value.updated
        ? `Pulled new assistant runtime image (${shortRef(r.value.imageId)}). ${who} recreating containers; each one's chat pauses for about a minute.`
        : `Image is already up to date (${shortRef(r.value.imageId)}). ${who} recreating and re-checking containers.`
    );
    (onUpdateSuccess ?? onRefresh)();
  };

  const c = status.containers;
  const t = status.tenants;
  const verified = status.imageId !== "";
  const failed = status.lastUpdate?.outcome === "failed";
  const badgeLabel =
    status.state === "OK"
      ? !verified
        ? "Not verified"
        : failed
          ? "Last update failed"
          : status.updateAvailable === true
            ? "New version available"
            : c && c.outdated > 0
              ? `${c.outdated} outdated`
              : status.updateAvailable === null
                ? "Latest not checked"
                : "Up to date"
      : status.state === "NOT_CONFIGURED"
        ? "Not configured"
        : status.state === "UNSUPPORTED"
          ? "Provisioner outdated"
          : "Provisioner unavailable";

  return (
    <section className="notice-card runtime-card" aria-labelledby="runtime-h">
      <h2 id="runtime-h">Assistant runtime</h2>
      <p>
        {status.state === "OK" ? (
          <span
            className={
              !verified
                ? "badge"
                : failed
                  ? "badge bad"
                  : status.updateAvailable !== false || (c && c.outdated > 0)
                    ? "badge"
                    : "badge ok"
            }
          >
            {badgeLabel}
          </span>
        ) : (
          <span className={status.state === "NOT_CONFIGURED" ? "badge" : "badge bad"}>{badgeLabel}</span>
        )}
      </p>
      <p className="label">
        Pulls the latest assistant runtime image on the host provisioner and rolls every active tenant container onto it in the background.
      </p>
      {status.state === "NOT_CONFIGURED" && (
        <p className="notice" role="status">
          The host provisioner is not configured, so image updates are unavailable.
        </p>
      )}
      {status.state === "UNSUPPORTED" && (
        <p className="notice" role="status">
          The host provisioner does not expose image update endpoints yet. Update the host provisioner binary to enable one-click updates.
        </p>
      )}
      {status.state === "UNAVAILABLE" && (
        <p className="notice" role="status">
          Could not reach the host provisioner right now.
        </p>
      )}
      {status.state === "OK" && (
        <>
          <p className="label">
            Pull target: <code className="mono">{status.pullTarget || "—"}</code> · Active:{" "}
            <code className="mono" title={status.activeImage}>
              {shortRef(status.activeImage)}
            </code>{" "}
            · Built {shortDate(status.createdAt)}
          </p>
          {status.lastUpdate && (
            <p className="label">
              Last update: {shortDate(status.lastUpdate.at)}, {updateReasonText(status.lastUpdate.outcome, status.lastUpdate.reason)}
            </p>
          )}
          <dl className="writing-counts">
            <div>
              <dt className="label">containers current</dt>
              <dd>{c ? `${verified ? c.upToDate : "—"}/${c.total}` : "—"}</dd>
            </div>
            <div>
              <dt className="label">accounts ready</dt>
              <dd>{t.ready}</dd>
            </div>
            <div>
              <dt className="label">updating</dt>
              <dd>{t.configuring}</dd>
            </div>
            <div>
              <dt className="label">failed</dt>
              <dd>{t.failed}</dd>
            </div>
            <div>
              <dt className="label">unprovisioned</dt>
              <dd>{t.unprovisioned}</dd>
            </div>
          </dl>
        </>
      )}
      {error && (
        <p className="notice" role="alert">
          {error}
        </p>
      )}
      {ownUpdating ? (
        <p className="label" role="status">
          Your own account is updating too. The card will refresh when it finishes.
        </p>
      ) : (
        notice && (
          <p className="label" role="status">
            {notice}
          </p>
        )
      )}
      <p className="tool-actions">
        <button type="button" disabled={busy || ownUpdating || refreshing || status.state !== "OK"} onClick={() => void runUpdate()}>
          {busy ? "Pulling image…" : "Update all containers"}
        </button>
        <button type="button" className="quiet" disabled={busy || ownUpdating || refreshing} onClick={onRefresh}>
          {refreshing ? "Refreshing…" : "Refresh"}
        </button>
      </p>
    </section>
  );
}
