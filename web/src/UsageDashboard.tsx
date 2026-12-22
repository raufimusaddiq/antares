import { Panel } from "./Panel";
import { useEffect, useState } from "react";
import { describeCode, getUsageRange, type UsageRange, type UsageTotals } from "./chatApi";
import { formatDay, grouped, rupiah as rpMoney } from "./format";

// Usage dashboard (#151, PRD §21.7): gateway totals, by day and by model include helper calls and carry cost, tokens
// and cached tokens; by chat stays Antares' own token numbers with no cost. Costs are gateway costs converted to
// rupiah estimates. When the gateway cannot be read, Antares' tokens are shown and costs are unavailable. Read only
// while open.

const num = grouped;
type TokenGroup = { runs: number; unreported?: number; input: number; output: number };
/** Tokens of a group: unknown when it has replies and none of them reported usage, never 0. */
export const tokens = (t: TokenGroup) => (t.runs > 0 && (t.unreported ?? 0) === t.runs ? "unknown" : num(t.input + t.output));
const rp = (n: number | null) => (n === null ? "unavailable" : `≈ ${rpMoney(n)}`);
const unit = (n: number) => (n === 1 ? "call" : "calls");

function costText(data: UsageRange, t: UsageTotals): string {
  if (!data.costsAvailable || t.estimate === null) return "costs unavailable";
  return t.unpriced > 0 ? `at least ${rpMoney(t.estimate)}` : rp(t.estimate);
}

function caveats(t: UsageTotals): string {
  const parts: string[] = [];
  if (t.unreported) parts.push(`${t.unreported} with no usage reported`);
  if (t.unpriced) parts.push(`${t.unpriced} unpriced ${unit(t.unpriced)}; spend is a minimum`);
  return parts.length ? ` (${parts.join(", ")})` : "";
}

export function UsageDashboard({ page = false }: { page?: boolean } = {}) {
  const [open, setOpen] = useState(page);
  const [days, setDays] = useState<7 | 30 | 90>(7);
  const [data, setData] = useState<UsageRange | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    let live = true;
    setData(null);
    setError("");
    void getUsageRange(days).then((r) => {
      if (!live) return;
      if (r.ok) setData(r.value);
      else setError(describeCode(r.code));
    });
    return () => {
      live = false;
    };
  }, [open, days]);

  const peakTokens = data ? Math.max(0, ...data.byDay.map((d) => d.input + d.output)) : 0;
  const peak = Math.max(1, peakTokens);
  // No replies in the range is a real answer, not a broken panel: say so, and say why a chat's chip can be larger.
  const empty = data !== null && data.total.runs === 0 && data.byChat.length === 0;
  const chartEmpty = data !== null && data.byDay.every((d) => d.input + d.output === 0);
  const hasCosts = data?.costsAvailable === true;
  const firstDay = data?.byDay[0]?.day;
  const lastDay = data?.byDay[data.byDay.length - 1]?.day;

  return (
    <Panel page={page} className="usage-panel" title="Usage" onToggle={setOpen}>
      {open && (
        <>
          <div className="actions" role="group" aria-label="Range">
            {([7, 30, 90] as const).map((d) => (
              <button key={d} type="button" className={d === days ? "quiet on" : "quiet"} aria-pressed={d === days} onClick={() => setDays(d)}>
                {d} days
              </button>
            ))}
          </div>
          {error && <p role="alert">{error}</p>}
          {!data ? (
            !error && <p className="label">Loading…</p>
          ) : (
            <>
              <p>
                {empty ? (
                  <>
                    <strong>No replies in the last {data.days} days</strong> (since {formatDay(data.since)}, UTC). The usage chip in a chat shows
                    that chat's lifetime total, so it can be larger than this period.
                  </>
                ) : (
                  <>
                    <strong>{tokens(data.total)} tokens</strong> in {num(data.total.runs)} {hasCosts ? "calls" : "replies"} in the last {data.days} days (since{" "}
                    {formatDay(data.since)}, UTC) ·{hasCosts ? ` estimated spend ${costText(data, data.total)}` : " costs unavailable"}
                    {caveats(data.total)}
                  </>
                )}
              </p>
              {hasCosts ? (
                <p className="label">Costs are rupiah estimates converted from dollar prices, not the provider's bill.</p>
              ) : (
                <p className="label" role="status">
                  Costs are unavailable right now; the token numbers are what Antares recorded.
                </p>
              )}
              {hasCosts && data.costSince && <p className="label">Calls, tokens and costs above and by model are counted since {formatDay(data.costSince)}. The list by chat covers the whole period.</p>}

              <h3>Tokens per day</h3>
              {chartEmpty ? (
                <p className="label">No tokens reported in this range, so there is nothing to chart.</p>
              ) : (
                <>
                  <div className="usage-bars" role="img" aria-label={`Tokens per day, ${formatDay(data.byDay[0].day)} to ${formatDay(data.byDay[data.byDay.length - 1].day)}; the table below has the figures`}>
                    {data.byDay.map((d) => {
                      const t = d.input + d.output;
                      return (
                        <span
                          key={d.day}
                          className="usage-bar"
                          title={`${formatDay(d.day)}: ${tokens(d)} tokens, ${num(d.runs)} ${hasCosts ? "calls" : "replies"}, ${hasCosts ? `estimated cost ${costText(data, d)}` : "costs unavailable"}`}
                        >
                          <span style={{ height: `${t === 0 ? 0 : Math.max(2, (t / peak) * 100)}%` }} />
                        </span>
                      );
                    })}
                  </div>
                  {firstDay && lastDay && (
                    <p className="label usage-chart-meta">
                      {formatDay(firstDay)} to {formatDay(lastDay)} · Peak {num(peakTokens)} tokens per day
                    </p>
                  )}
                </>
              )}
              <details>
                <summary>Per day as a table</summary>
                <div className="table-wrap">
                  <table className="usage-table">
                    <thead>
                      <tr>
                        <th scope="col">Day (UTC)</th>
                        {hasCosts && <th scope="col">Est. cost</th>}
                        <th scope="col">{hasCosts ? "Calls" : "Replies"}</th>
                        <th scope="col">Tokens</th>
                        <th scope="col">Cached</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.byDay.map((d) => (
                        <tr key={d.day}>
                          <td>{formatDay(d.day)}</td>
                          {hasCosts && <td><span className="cell-label">Est. cost</span>{costText(data, d)}</td>}
                          <td><span className="cell-label">{hasCosts ? "Calls" : "Replies"}</span>{num(d.runs)}</td>
                          <td><span className="cell-label">Tokens</span>{tokens(d)}</td>
                          <td><span className="cell-label">Cached</span>{num(d.cacheRead)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </details>

              <h3>By model</h3>
              {data.byModel.length === 0 ? (
                <p className="label">No reported usage in this range.</p>
              ) : (
                <div className="table-wrap">
                  <table className="usage-table">
                    <thead>
                      <tr>
                        <th scope="col">Model</th>
                        {hasCosts && <th scope="col">Est. cost</th>}
                        <th scope="col">{hasCosts ? "Calls" : "Replies"}</th>
                        <th scope="col">Input</th>
                        <th scope="col">Output</th>
                        <th scope="col">Cached</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.byModel.map((m) => (
                        <tr key={m.model}>
                          <td>{m.model || "not reported"}</td>
                          {hasCosts && <td><span className="cell-label">Est. cost</span>{costText(data, m)}</td>}
                          <td><span className="cell-label">{hasCosts ? "Calls" : "Replies"}</span>{num(m.runs)}</td>
                          <td><span className="cell-label">Input</span>{num(m.input)}</td>
                          <td><span className="cell-label">Output</span>{num(m.output)}</td>
                          <td><span className="cell-label">Cached</span>{num(m.cacheRead)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <h3>By chat</h3>
              {data.byChat.length === 0 ? (
                <p className="label">No replies in this range.</p>
              ) : (
                <div className="table-wrap">
                  <table className="usage-table usage-chat">
                    <thead>
                      <tr>
                        <th scope="col">Chat</th>
                        <th scope="col">Replies</th>
                        <th scope="col">Tokens</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.byChat.map((c) => (
                        <tr key={c.chatId || "deleted"}>
                          <td>{c.deleted ? "Deleted chats" : c.title || "Untitled"}</td>
                          <td><span className="cell-label">Replies</span>{num(c.runs)}{c.unreported ? ` (${c.unreported} unreported)` : ""}</td>
                          <td><span className="cell-label">Tokens</span>{tokens(c)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </>
      )}
    </Panel>
  );
}
