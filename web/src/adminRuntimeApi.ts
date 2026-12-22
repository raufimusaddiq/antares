import { call } from "./adminApi";

export interface RuntimeContainerSummary {
  total: number;
  running: number;
  upToDate: number;
  outdated: number;
}

export interface RuntimeTenantCounts {
  ready: number;
  configuring: number;
  failed: number;
  unprovisioned: number;
}

export interface RuntimeLastUpdate {
  at: string;
  outcome: "ok" | "failed" | "kept_old";
  reason: string;
}

export interface RuntimeStatus {
  state: "OK" | "NOT_CONFIGURED" | "UNSUPPORTED" | "UNAVAILABLE";
  pullTarget: string;
  activeImage: string;
  imageId: string;
  digest: string;
  createdAt: string;
  latestDigest: string;
  latestCheckedAt: string;
  updateAvailable: boolean | null;
  containers: RuntimeContainerSummary | null;
  tenants: RuntimeTenantCounts;
  lastUpdate?: RuntimeLastUpdate;
}

export interface RuntimeUpdateResult {
  pullTarget: string;
  activeImage: string;
  imageId: string;
  digest: string;
  createdAt: string;
  updated: boolean;
  reverifying: number;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

function parseTenants(v: unknown): RuntimeTenantCounts | null {
  const o = obj(v);
  if (!o) return null;
  const ready = num(o.ready);
  const configuring = num(o.configuring);
  const failed = num(o.failed);
  const unprovisioned = num(o.unprovisioned);
  if (ready === null || configuring === null || failed === null || unprovisioned === null) return null;
  return { ready, configuring, failed, unprovisioned };
}

function parseContainers(v: unknown): RuntimeContainerSummary | null {
  const o = obj(v);
  if (!o) return null;
  const total = num(o.total);
  const running = num(o.running);
  const upToDate = num(o.upToDate);
  const outdated = num(o.outdated);
  if (total === null || running === null || upToDate === null || outdated === null) return null;
  return { total, running, upToDate, outdated };
}

function parseLastUpdate(v: unknown): RuntimeLastUpdate | null {
  const o = obj(v);
  if (!o) return null;
  const outcome = o.outcome;
  if (outcome !== "ok" && outcome !== "failed" && outcome !== "kept_old") return null;
  return { at: str(o.at), outcome, reason: str(o.reason) };
}

export function parseRuntimeStatus(v: unknown): RuntimeStatus | null {
  const o = obj(v);
  const tenants = parseTenants(o?.tenants);
  if (!o || !tenants) return null;
  const state = o.state;
  if (state !== "OK" && state !== "NOT_CONFIGURED" && state !== "UNSUPPORTED" && state !== "UNAVAILABLE") return null;
  const containers = o.containers === undefined || o.containers === null ? null : parseContainers(o.containers);
  if (state === "OK" && containers === null) return null;
  const rawLastUpdate = o.lastUpdate;
  const lastUpdate = rawLastUpdate === undefined || rawLastUpdate === null ? undefined : parseLastUpdate(rawLastUpdate);
  if (rawLastUpdate !== undefined && rawLastUpdate !== null && lastUpdate === null) return null;
  const rawAvailability = o.updateAvailable;
  if (rawAvailability !== undefined && rawAvailability !== null && typeof rawAvailability !== "boolean") return null;
  return {
    state,
    pullTarget: str(o.pullTarget),
    activeImage: str(o.activeImage),
    imageId: str(o.imageId),
    digest: str(o.digest),
    createdAt: str(o.createdAt),
    latestDigest: str(o.latestDigest),
    latestCheckedAt: str(o.latestCheckedAt),
    updateAvailable: typeof rawAvailability === "boolean" ? rawAvailability : null,
    containers,
    tenants,
    ...(lastUpdate ? { lastUpdate } : {}),
  };
}

export function parseRuntimeUpdateResult(v: unknown): RuntimeUpdateResult | null {
  const o = obj(v);
  const reverifying = num(o?.reverifying);
  if (!o || reverifying === null || typeof o.updated !== "boolean") return null;
  return {
    pullTarget: str(o.pullTarget),
    activeImage: str(o.activeImage),
    imageId: str(o.imageId),
    digest: str(o.digest),
    createdAt: str(o.createdAt),
    updated: o.updated,
    reverifying,
  };
}

export const getRuntimeStatus = (signal?: AbortSignal) => call("GET", "/api/admin/runtime-update", parseRuntimeStatus, undefined, signal);
export const triggerRuntimeUpdate = () => call("POST", "/api/admin/runtime-update", parseRuntimeUpdateResult, {});
