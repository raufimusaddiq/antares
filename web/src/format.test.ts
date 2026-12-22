import { describe, expect, it } from "vitest";
import { formatDay, formatNumber, formatWhen, grouped, rupiah } from "./format";

describe("grouped numbers", () => {
  it("groups the Indonesian way, also for counts", () => {
    expect(grouped(4053234)).toBe("4.053.234");
    expect(grouped(516)).toBe("516");
    expect(grouped(0)).toBe("0");
  });
});

describe("reply-data numbers", () => {
  const parse = (s: string): number => Number(s.replace(/\./g, "").replace(/,/g, "."));
  it("keeps every significant digit, groups the Indonesian way, and round-trips", () => {
    const values = [6000000, 1234.5, 0.000045, 0.00149, -0.000004, -1234.5, 0.1 + 0.2, 1e-7, 1.5e21, 42];
    expect(values.map((v) => formatNumber(v))).toEqual([
      "6.000.000",
      "1.234,5",
      "0,000045",
      "0,00149",
      "-0,000004",
      "-1.234,5",
      "0,30000000000000004",
      "1e-7",
      "1,5e+21",
      "42",
    ]);
    for (const v of values) expect(parse(formatNumber(v))).toBe(v);
    expect(formatNumber(0)).toBe("0");
    expect(formatNumber(-0)).toBe("0");
  });
  it("never groups years or identifier columns, and leaves numeric strings alone", () => {
    expect(formatNumber(2024)).toBe("2024");
    expect(formatNumber(1900)).toBe("1900");
    expect(formatNumber(2100)).toBe("2100");
    for (const header of ["year", "tahun", "ID", "code", "kode", "No", "nomor", "SKU", "zip", "pin", "phone", "port"]) {
      expect(formatNumber(6000000, header), header).toBe("6000000");
    }
    expect(formatNumber(6000000, "Encoder")).toBe("6.000.000");
    expect(formatNumber(6000000, "north")).toBe("6.000.000");
    expect(formatNumber("6.000.000")).toBe("6.000.000");
    expect(formatNumber("1234.5")).toBe("1234.5");
  });

  it("splits underscore and camel-case headings before matching identifiers", () => {
    for (const header of ["order_id", "ItemCode", "Customer_ID", "PostalCode", "AccountNumber"]) {
      expect(formatNumber(6000000, header), header).toBe("6000000");
      expect(formatNumber(10000023, header), header).toBe("10000023");
    }
  });

  it("groups a year-sized amount or quantity when the heading names a quantity", () => {
    for (const header of ["Amount", "Amount 2024", "Quantity", "Price", "Total", "Jumlah", "Harga", "Stok"]) {
      expect(formatNumber(2024, header), header).toBe("2.024");
      expect(formatNumber(-2024, header), header).toBe("-2.024");
    }
    expect(formatNumber(2024, "Year")).toBe("2024");
    expect(formatNumber(2024, "Tahun")).toBe("2024");
  });
});

describe("formatDay", () => {
  it("shows the day as the design does, from the digits and not the viewer's time zone", () => {
    expect(formatDay("2026-11-08T23:59:59Z")).toBe("8 Nov 2026");
    expect(formatDay("2026-01-02T00:00:00Z", false)).toBe("2 Jan");
  });
  it("shows what is not an ISO date as it came", () => {
    expect(formatDay("")).toBe("");
    expect(formatDay("soon")).toBe("soon");
    expect(formatDay("2026-13-01")).toBe("2026-13-01");
  });
});

describe("formatWhen", () => {
  it("is the day plus the UTC time, converted to UTC", () => {
    expect(formatWhen("2026-01-02T03:04:05Z")).toBe("2 Jan 2026, 03:04 UTC");
    expect(formatWhen("2026-10-27T02:30:00+07:00")).toBe("26 Oct 2026, 19:30 UTC");
  });
  it("is a dash for empty and shows junk as received", () => {
    expect(formatWhen("")).toBe("—");
    expect(formatWhen("not a date")).toBe("not a date");
  });
});

describe("rupiah", () => {
  it("is whole rupiah, grouped, and a dash when unknown", () => {
    expect(rupiah(127668.97)).toBe("Rp 127.669");
    expect(rupiah(5500)).toBe("Rp 5.500");
    expect(rupiah(null)).toBe("—");
  });
});
