// One place for the numbers and days the user reads. The rule for this app: counts are grouped the same way
// everywhere (the Indonesian way, with dots: 4.053.234), days are "9 Dec 2026" (the design's form), and a
// timestamp is "9 Dec 2026, 20:48 UTC". Rupiah amounts keep their id-ID form (Rp 127.668,97) because that is
// how money is written in Indonesia; the grouping separators differ, the meaning does not.

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Whole numbers grouped the Indonesian way: 6.000.000. */
export const grouped = (n: number): string => new Intl.NumberFormat("id-ID").format(n);

// Columns whose heading names a year, id, code or number label are identifiers, never quantities.
const IDENTIFIER_WORDS = new Set(["year", "tahun", "id", "code", "kode", "no", "nomor", "sku", "zip", "pin", "phone", "port", "account"]);
// A heading that names a quantity groups a year-sized value; it is not a calendar year.
const QUANTITY_WORDS = new Set(["amount", "quantity", "quantities", "qty", "price", "total", "jumlah", "harga", "stok"]);

function headingWords(header: string): string[] {
  return header
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .map((word) => word.toLowerCase())
    .filter(Boolean);
}

function groupDigits(s: string): string {
  return s.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
}

/** A reply-data number: Indonesian grouping, every significant digit, -0 is 0, extreme values in scientific
 *  notation. Years (1900–2100) and identifier columns are never grouped; numeric strings stay as written. */
export function formatNumber(value: number | string, header = ""): string {
  if (typeof value === "string") return value;
  if (!Number.isFinite(value)) return String(value);
  if (value === 0) return "0";
  const abs = Math.abs(value);
  if (abs >= 1e21 || abs < 1e-6) return value.toExponential().replace(".", ",");
  const [int, frac] = abs.toString().split(".");
  const words = headingWords(header);
  const identifierHeading = words.some((word) => IDENTIFIER_WORDS.has(word));
  const quantityHeading = words.some((word) => QUANTITY_WORDS.has(word));
  const year = !quantityHeading && frac === undefined && abs >= 1900 && abs <= 2100;
  const identifier = identifierHeading || year;
  const whole = identifier ? int : groupDigits(int);
  const sign = value < 0 ? "-" : "";
  return sign + whole + (frac ? "," + frac : "");
}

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
