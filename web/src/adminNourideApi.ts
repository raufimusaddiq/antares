import { call } from "./adminApi";

export interface NourideContainerSummary {
  total: number;
  running: number;
  upToDate: number;
  outdated: number;
}

export interface NourideTenantCounts {
  ready: number;
  configuring: number;
  failed: number;
  unprovisioned: number;
}

export interface NourideStatus {
  state: "OK" | "NOT_CONFIGURED" | "UNSUPPORTED" | "UNAVAILABLE";
  pullTarget: string;
  activeImage: string;
  imageId: string;
  digest: string;
  createdAt: string;
  containers: NourideContainerSummary | null;
  tenants: NourideTenantCounts;
}

export interface NourideUpdateResult {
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

function parseTenants(v: unknown): NourideTenantCounts | null {
  const o = obj(v);
  if (!o) return null;
  const ready = num(o.ready);
  const configuring = num(o.configuring);
  const failed = num(o.failed);
  const unprovisioned = num(o.unprovisioned);
  if (ready === null || configuring === null || failed === null || unprovisioned === null) return null;
  return { ready, configuring, failed, unprovisioned };
}

function parseContainers(v: unknown): NourideContainerSummary | null {
  const o = obj(v);
  if (!o) return null;
  const total = num(o.total);
  const running = num(o.running);
  const upToDate = num(o.upToDate);
  const outdated = num(o.outdated);
  if (total === null || running === null || upToDate === null || outdated === null) return null;
  return { total, running, upToDate, outdated };
}

export function parseNourideStatus(v: unknown): NourideStatus | null {
  const o = obj(v);
  const tenants = parseTenants(o?.tenants);
  if (!o || !tenants) return null;
  const state = o.state;
  if (state !== "OK" && state !== "NOT_CONFIGURED" && state !== "UNSUPPORTED" && state !== "UNAVAILABLE") return null;
  const containers = o.containers === undefined || o.containers === null ? null : parseContainers(o.containers);
  if (state === "OK" && containers === null) return null;
  return {
    state,
    pullTarget: str(o.pullTarget),
    activeImage: str(o.activeImage),
    imageId: str(o.imageId),
    digest: str(o.digest),
    createdAt: str(o.createdAt),
    containers,
    tenants,
  };
}

export function parseNourideUpdateResult(v: unknown): NourideUpdateResult | null {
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

export const getNourideStatus = (signal?: AbortSignal) => call("GET", "/api/admin/nouride-update", parseNourideStatus, undefined, signal);
export const triggerNourideUpdate = () => call("POST", "/api/admin/nouride-update", parseNourideUpdateResult, {});
