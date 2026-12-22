// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import RichBlock from "./Block";
import { ReplyContext, toolResultTexts, trustedAddresses } from "./reply";
import { check, recover } from "./validate";

beforeAll(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
  globalThis.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } } as never;
  Element.prototype.scrollTo = () => {};
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

const json = (status: number, body?: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

// Exact assistant replies from the 22 Dec 2026 audit (qwen4, eval v6).
const qwen62 = String.raw`root = Card([hdr, chart, note])
hdr = CardHeader("Weather forecast", "Highs and lows, " + $w.city)
chart = LineChart(labels, [high, low], "natural", "Date", "°C")
labels = w.days.date
high = Series("High", w.days.highC)
low = Series("Low", w.days.lowC)
w = Query("public_json", {url: "https://api.example.com/weather.json"}, {city: null, days: []})
note = TextContent("Exact values from the feed; no smoothing.")`;

const qwen54 = String.raw`root = Card([hdr, facts])
hdr = CardHeader("Rincian biaya", "Dari pesan giliran 1")
facts = EntityList([sewa, katering], "default", "Item", "Biaya", "number", tot)
sewa = {left: "Sewa", right: "Rp 500.000", rightVariant: "number"}
katering = {left: "Katering", right: "Rp 300.000", rightVariant: "number"}
tot = {left: "Total", right: "Rp 800.000", rightVariant: "number"}`;

const qwen26 = String.raw`root = Card([title, note, sections, outro])

title = CardHeader("Mesin kasir toko", "Empat bagian berurutan: input, hitung, struk, laporan harian")
note = TextContent("Satu transaksi = satu object. Semua bagian di bawah cuma baca object yang sama. Angka contoh bersifat ilustrasi.")

sections = SectionBlock([s1, s2, s3, s4], false)

s1 = SectionItem("input", "1. Input transaksi", [h1, t1, c1])
h1 = InlineHeader("Input transaksi", "Scan barcode atau ketik kode + qty")
t1 = TextContent("Kasir memindai produk. Mesin menambahkan { sku, qty, price } ke keranjang; qty > 1 digabung jadi satu baris.")
c1 = CodeBlock("js", "cart.push({ sku: \"SKU-123\", qty: 2, price: 15000 })")

s2 = SectionItem("hitung", "2. Hitung total & kembalian", [h2, t2, c2])
h2 = InlineHeader("Hitung total & kembalian", "Dihitung dari keranjang, tanpa input ulang")
t2 = TextContent("Subtotal = Σ(harga × qty). Total = subtotal dikurangi diskon. Kembalian = uang dibayar − total.")
c2 = CodeBlock("js", "const subtotal = cart.reduce((s, i) => s + i.price * i.qty, 0) // 30000\nconst total = subtotal - diskon\nconst change = paid - total // 50000 - 30000 = 20000")

s3 = SectionItem("struk", "3. Cetak struk", [h3, rows, list, c3])
h3 = InlineHeader("Cetak struk", "Cetakan = object transaksi yang sama, bukan data baru")
rows = [{ left: "SKU-123 × 2", right: "Rp 30.000" }, { left: "Dibayar", right: "Rp 50.000" }]
list = EntityList(rows, "default", { left: "Struk #0001", right: "Jumlah" }, { left: "Kembali", right: "Rp 20.000" })
c3 = CodeBlock("js", "receipt = { no: seq++, items: cart, total, change, at: new Date() }\nprint(receipt)")

s4 = SectionItem("laporan", "4. Simpan laporan harian", [h4, t4, c4])
h4 = InlineHeader("Simpan laporan harian", "Agregat dari struk yang sudah tersimpan")
t4 = TextContent("Tidak ada hitung ulang: kasir hanya menjumlah total semua struk hari itu, plus jumlah transaksi dan rekap per produk.")
c4 = CodeBlock("js", "const day = receipts.filter(r => sameDay(r.at, today))\nsave({ date: today, count: day.length, sales: day.reduce((s, r) => s + r.total, 0) })")

outro = TextContent("Kalau ganti printer atau ganti format laporan, cuma lapisan struk/laporan yang berubah — keranjang dan perhitungan tetap.")`;

const qwen50 = String.raw`root = Card([facts, sources])
facts = EntityList(rows)
rows = [{left: "Parkir mobil 3 jam", right: "Rp 15.000"}, {left: "Jam buka", right: "06.00–22.00"}]
note = TextContent("Mobil Rp 5.000/jam × 3 = Rp 15.000 [1]. Buka 06.00–22.00 [2].")
sources = [
  {title: "Tarif parkir", sourceName: "parkir.example", url: "https://parkir.example/tarif"},
  {title: "Jam buka", sourceName: "buka.example", url: "https://buka.example/jam"}
]

facts = EntityList([
  {left: "Mobil 3 jam", right: "Rp 15.000"},
  {left: "Jam buka", right: "06.00–22.00"}
])
note = TextContent("Rp 5.000/jam × 3 = Rp 15.000 [1]. Buka 06.00–22.00 [2].")
root = Card([facts, note], sources)`;

const qwen27 = String.raw`root = Card([title, tabs])
title = CardHeader("Dialog controls", "Keyboard vs touch — same two actions")
tabs = Tabs([kbTab, touchTab])
kbTab = TabItem("kb", "Keyboard", [kbHead, kbTable])
kbHead = InlineHeader("Keyboard", "Key presses")
kbTable = Table([kbAct, kbKey])
kbAct = Col("Action", actions)
kbKey = Col("Key", kbKeys)
kbKeys = ["Enter", "Esc"]
touchTab = TabItem("touch", "Touch", [tHead, tTable])
tHead = InlineHeader("Touch", "Screen taps")
tTable = Table([tAct, tTarget])
tAct = Col("Action", actions)
tTarget = Col("Tap", touchTargets)
touchTargets = ["Tap OK", "Tap Cancel"]
actions = ["Confirm", "Cancel"]
note = TextContent("Identical behavior in both views; only the input device differs.")
tabs2 = Tabs([kbTab, touchTab])

Fix: note unreferenced — fold it into Card.

root = Card([title, tabs, note])
title = CardHeader("Dialog controls", "Keyboard vs touch — same two actions")
tabs = Tabs([kbTab, touchTab])
kbTab = TabItem("kb", "Keyboard", [kbHead, kbTable])
kbHead = InlineHeader("Keyboard", "Key presses")
kbTable = Table([kbAct, kbKey])
kbAct = Col("Action", actions)
kbKey = Col("Key", kbKeys)
kbKeys = ["Enter", "Esc"]
touchTab = TabItem("touch", "Touch", [tHead, tTable])
tHead = InlineHeader("Touch", "Screen taps")
tTable = Table([tAct, tTarget])
tAct = Col("Action", actions)
tTarget = Col("Tap", touchTargets)
touchTargets = ["Tap OK", "Tap Cancel"]
actions = ["Confirm", "Cancel"]
note = TextContent("Identical behavior in both views; only the input device differs.")`;

const inOrder = (text: string, parts: string[]) => {
  let from = 0;
  for (const part of parts) {
    const at = text.indexOf(part, from);
    expect(at, part + " in " + text).toBeGreaterThanOrEqual(from);
    from = at + part.length;
  }
};

describe("real qwen4 audit replies", () => {
  it("qwen4 n=62 replaces $w.city with the declared statement w.city outside strings", async () => {
    const got = recover(qwen62);
    expect(got.ok).toBe(true);
    expect(got.outcome).toBe("recovered");
    expect(got.program).toContain('"Highs and lows, " + w.city');
    expect(got.program).not.toContain("$w");
    expect(got.verdict).toEqual({ ok: true });
    expect(check(got.program)).toEqual({ ok: true });
    const fetchMock = vi.fn(async () => json(200, { data: { city: "Bandung", days: [] }, fetchedAt: "2026-12-22T10:00:00Z" }));
    vi.stubGlobal("fetch", fetchMock);
    const { container } = render(
      <ReplyContext.Provider value={{ reply: null, trusted: ["https://api.example.com/weather.json"], live: true }}>
        <RichBlock source={qwen62} />
      </ReplyContext.Provider>,
    );
    await waitFor(() => expect(container.textContent).toContain("Bandung"));
    expect(container.querySelector(".ou-note")).toBeNull();
    expect(container.textContent).toContain("Weather forecast");
  });

  const qwen65 = String.raw`root = Card([head, photo, avail, price])
head = CardHeader("Table lamp", "Photo + live stock")
photo = ImageBlock(imgUrl, "Lamp")
imgUrl = "https://photos.example.com/lamp.png"
avail = Callout(variant, statusTitle, statusDesc)
stock = Query("public_json", {url: stockUrl}, null)
stockUrl = "https://api.example.com/stock.json"
variant = stock.inStock == null ? "neutral" : (stock.inStock ? "success" : "danger")
statusTitle = stock.inStock == null ? "" : (stock.inStock ? "In stock" : "Out of stock")
statusDesc = stock.inStock == null ? "" : (stock.inStock ? "Available now" : "Unavailable")
price = TextContent(priceText, "large-heavy")
priceText = stock.price == null ? "" : "Price: " + stock.currency + " " + stock.price`;

  it("qwen4 n=65 inlines a named literal url, renders its photo and dashes until live data", async () => {
    const got = recover(qwen65);
    expect(got.ok).toBe(true);
    expect(got.outcome).toBe("recovered");
    expect(got.verdict).toEqual({ ok: true });
    expect(got.program).toContain('stock = Query("public_json", {url: "https://api.example.com/stock.json"}, null)');
    expect(got.program).not.toContain("stockUrl");
    expect(check(got.program)).toEqual({ ok: true });
    let resolve!: (r: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((r) => (resolve = r)));
    vi.stubGlobal("fetch", fetchMock);
    const photo = "https://photos.example.com/lamp.png";
    const { container } = render(
      <ReplyContext.Provider
        value={{
          reply: null,
          trusted: trustedAddresses(
            [{ role: "user", text: "Show stock from https://api.example.com/stock.json" }],
            toolResultTexts([{ state: "done", summary: "Photo: " + photo }]),
          ),
          live: true,
        }}
      >
        <RichBlock source={qwen65} />
      </ReplyContext.Provider>,
    );
    expect(container.querySelector("img")?.getAttribute("src")).toBe(`/api/reply-image?url=${encodeURIComponent(photo)}`);
    expect(container.textContent).toContain("Table lamp");
    expect(container.textContent).toContain("—");
    expect(container.textContent).not.toContain("In stock");
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    resolve(json(200, { data: { inStock: true, price: 12.5, currency: "USD" }, fetchedAt: "2026-12-22T10:00:00Z" }));
    await waitFor(() => expect(container.textContent).toContain("In stock"));
    expect(container.textContent).toContain("Available now");
    expect(container.textContent).toContain("Price: USD 12.5");
  });

  it("qwen4 n=65 trust sees the inlined address only from the user or a finished tool result", async () => {
    const url = "https://api.example.com/stock.json";
    const fetchMock = vi.fn(async () =>
      json(200, { data: { inStock: true, price: 7, currency: "EUR" }, fetchedAt: "2026-12-22T10:00:00Z" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const blocked = render(
      <ReplyContext.Provider
        value={{
          reply: null,
          trusted: trustedAddresses(
            [{ role: "assistant", text: "Data: " + url }],
            toolResultTexts([{ state: "failed", summary: url }, { state: "running", summary: url }]),
          ),
          live: true,
        }}
      >
        <RichBlock source={qwen65} />
      </ReplyContext.Provider>,
    );
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Load data" }));
    await waitFor(() => expect(blocked.container.textContent).toContain("In stock"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    blocked.unmount();

    const fromUser = render(
      <ReplyContext.Provider
        value={{
          reply: null,
          trusted: trustedAddresses([{ role: "user", text: "Use " + url }], []),
          live: true,
        }}
      >
        <RichBlock source={qwen65} />
      </ReplyContext.Provider>,
    );
    await waitFor(() => expect(fromUser.container.textContent).toContain("In stock"));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fromUser.unmount();

    const fromTool = render(
      <ReplyContext.Provider
        value={{
          reply: null,
          trusted: trustedAddresses([], toolResultTexts([{ state: "done", summary: url }])),
          live: true,
        }}
      >
        <RichBlock source={qwen65} />
      </ReplyContext.Provider>,
    );
    await waitFor(() => expect(fromTool.container.textContent).toContain("In stock"));
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("qwen4 n=65 keeps dynamic, http and private urls refused", () => {
    const program = (defs: string, expr: string) =>
      `root = Card([t])\n${defs}\nq = Query("public_json", {url: ${expr}}, null)\nt = TextContent("x")`;
    const bad = [
      program('stockUrl = "https://api.example.com/" + "stock.json"', "stockUrl"),
      program('stockUrl = "https://api.example.com/stock.json"', "$stockUrl"),
      program('$stockUrl = "https://api.example.com/stock.json"', "$stockUrl"),
      program('stockUrl = "http://api.example.com/stock.json"', "stockUrl"),
      program('stockUrl = "https://10.0.0.5/stock.json"', "stockUrl"),
      program('stockUrl = "https://localhost/stock.json"', "stockUrl"),
    ];
    for (const source of bad) {
      expect(recover(source).ok, source).toBe(false);
      expect(check(source).ok, source).toBe(false);
    }
  });

  it("qwen4 n=62 only replaces undeclared, non-binding names and never string literals", () => {
    const mixed = String.raw`root = Card([t, u])
w = Query("public_json", {url: "https://api.example.com/w.json"}, {city: null})
t = TextContent($w.city)
u = TextContent("$w stays in text")`;
    const fixed = recover(mixed);
    expect(fixed.ok).toBe(true);
    expect(fixed.program).toContain("t = TextContent(w.city)");
    expect(fixed.program).toContain('u = TextContent("$w stays in text")');
    const declared = String.raw`root = Card([t])
$w = "x"
w = "y"
t = TextContent($w)`;
    expect(recover(declared).program).toBe(declared);
    const binding = String.raw`root = Card([form])
form = Form("ask", Buttons([Button("Send", @ToAssistant("Send"))]), [FormControl("Name", Input("name", "Your name", "text", null, $name))])
name = "x"`;
    expect(recover(binding).program).toBe(binding);
  });

  it("qwen4 n=54 turns string header arguments into a header and keeps the total row as footer", () => {
    const got = recover(qwen54);
    expect(got.ok).toBe(true);
    expect(got.outcome).toBe("recovered");
    expect(got.program).toContain('EntityList([sewa, katering], "default", {left: "Item", right: "Biaya"}, tot)');
    expect(got.program).not.toContain('"number", tot');
    expect(got.verdict).toEqual({ ok: true });
    const { container } = render(<RichBlock source={qwen54} />);
    expect(container.querySelector(".ou-note")).toBeNull();
    const text = container.textContent ?? "";
    inOrder(text, ["Item", "Biaya", "Sewa", "Rp 500.000", "Katering", "Rp 300.000", "Total", "Rp 800.000"]);
  });

  it("qwen4 n=26 shows every readable part and drops only the duplicate data array, with no note", () => {
    const got = recover(qwen26);
    expect(got.ok).toBe(true);
    expect(got.program).toBe(qwen26);
    expect(got.verdict).toEqual({ ok: true });
    const { container } = render(<RichBlock source={qwen26} />);
    expect(container.querySelector(".ou-note")).toBeNull();
    const text = container.textContent ?? "";
    inOrder(text, [
      "Mesin kasir toko",
      "1. Input transaksi",
      "Scan barcode atau ketik kode + qty",
      "2. Hitung total & kembalian",
      "3. Cetak struk",
      "Struk #0001",
      "Jumlah",
      "SKU-123 × 2",
      "Rp 30.000",
      "Dibayar",
      "Rp 50.000",
      "Kembali",
      "Rp 20.000",
      "4. Simpan laporan harian",
      "Kalau ganti printer atau ganti format laporan",
    ]);
    expect(text.match(/SKU-123 × 2/g)).toHaveLength(1);
  });

  it("qwen4 n=50 shows the final version with both sources and no note", () => {
    const got = recover(qwen50);
    expect(got.ok).toBe(true);
    expect(got.outcome).toBe("clean");
    expect(got.verdict).toEqual({ ok: true });
    expect(got.program).toContain('note = TextContent("Rp 5.000/jam × 3');
    expect(got.program).toContain("https://parkir.example/tarif");
    expect(got.program).toContain("https://buka.example/jam");
    expect(got.program).not.toContain("Parkir mobil 3 jam");
    const { container } = render(<RichBlock source={qwen50} />);
    expect(container.querySelector(".ou-note")).toBeNull();
    const text = container.textContent ?? "";
    inOrder(text, ["Mobil 3 jam", "Rp 15.000", "Jam buka", "06.00–22.00", "Rp 5.000/jam × 3"]);
    expect(text).toContain("Tarif parkir");
    expect(text).toContain("parkir.example");
    expect(text).toContain("Jam buka");
    expect(text).toContain("buka.example");
  });

  it("qwen4 n=27 shows the final version with the note and no old fix line or note disclosure", () => {
    const got = recover(qwen27);
    expect(got.ok).toBe(true);
    expect(got.outcome).toBe("clean");
    expect(got.verdict).toEqual({ ok: true });
    expect(got.program.match(/^root\s*=/gm)).toHaveLength(1);
    expect(got.program).toContain('note = TextContent("Identical behavior in both views; only the input device differs.")');
    expect(got.program).not.toContain("tabs2");
    expect(got.program).not.toContain("Fix:");
    const { container } = render(
      <ReplyContext.Provider value={{ reply: null, trusted: [], live: true }}>
        <RichBlock source={qwen27} />
      </ReplyContext.Provider>,
    );
    expect(container.querySelector(".ou-note")).toBeNull();
    const text = container.textContent ?? "";
    expect(text).not.toContain("Fix:");
    expect(text).toContain("Dialog controls");
    expect(text).toContain("Keyboard");
    expect(text).toContain("Confirm");
    expect(text).toContain("Cancel");
    expect(text).toContain("Enter");
    expect(text).toContain("Esc");
    expect(text).toContain("Touch");
    expect(text).toContain("Identical behavior in both views; only the input device differs.");
    expect(got.program).toContain('touchTargets = ["Tap OK", "Tap Cancel"]');
    expect(got.program).toContain("tTable = Table([tAct, tTarget])");
  });
});
