// One place for the numbers and days the user reads. The rule for this app: counts are grouped the same way
// everywhere (the Indonesian way, with dots: 4.053.234), days are "9 Dec 2026" (the design's form), and a
// timestamp is "9 Dec 2026, 20:48 UTC". Rupiah amounts keep their id-ID form (Rp 127.668,97) because that is
// how money is written in Indonesia; the grouping separators differ, the meaning does not.

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Whole numbers grouped the Indonesian way: 6.000.000. */
export const grouped = (n: number): string => new Intl.NumberFormat("id-ID").format(n);

/** "8 Nov 2026" from the date part of an ISO timestamp (or "8 Nov" without the year). Reads the digits rather
 *  than building a Date, so the day does not move with the viewer's time zone; anything that is not an ISO
 *  date is shown as it came. */
export function formatDay(iso: string, withYear = true): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  const month = m ? MONTHS[Number(m[2]) - 1] : undefined;
  if (!m || !month) return iso;
  return `${Number(m[3])} ${month}${withYear ? ` ${m[1]}` : ""}`;
}

/** "9 Dec 2026, 20:48 UTC" — the day in the design's form plus the UTC time; "—" for empty, junk as received. */
export function formatWhen(iso: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${formatDay(d.toISOString())}, ${hh}:${mm} UTC`;
}

/** Rupiah, whole: "Rp 127.669". Estimates are rounded to whole rupiah before this. */
export const rupiah = (n: number | null): string => (n === null ? "—" : `Rp ${grouped(Math.round(n))}`);
