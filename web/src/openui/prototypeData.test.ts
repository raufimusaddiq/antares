import { describe, expect, it } from "vitest";
import { sanitizeQueryData } from "./validate";

describe("live data object keys", () => {
  it("keeps JSON __proto__, constructor and prototype keys as plain own properties", () => {
    const raw = JSON.parse(
      '{"__proto__":{"polluted":"yes"},"constructor":{"prototype":{"ctor":"ok"}},"prototype":"plain","nested":{"__proto__":{"deep":"yes"},"constructor":"c","safe":1}}',
    ) as Record<string, any>;
    const clean = sanitizeQueryData(raw) as Record<string, any>;
    expect(Object.getPrototypeOf(clean)).toBe(Object.prototype);
    expect(Object.hasOwn(clean, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(clean, "__proto__")).toMatchObject({ value: { polluted: "yes" }, enumerable: true });
    expect(Object.getPrototypeOf(clean.__proto__)).toBe(Object.prototype);
    expect(clean.__proto__).toEqual({ polluted: "yes" });
    expect(Object.hasOwn(clean, "constructor")).toBe(true);
    expect(clean.constructor).toEqual({ prototype: { ctor: "ok" } });
    expect(Object.hasOwn(clean, "prototype")).toBe(true);
    expect(clean.prototype).toBe("plain");
    expect(Object.hasOwn(clean.nested, "__proto__")).toBe(true);
    expect(clean.nested.__proto__).toEqual({ deep: "yes" });
    expect(Object.getPrototypeOf(clean.nested)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).deep).toBeUndefined();
    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
    expect((Object.prototype as Record<string, unknown>).ctor).toBeUndefined();
  });
});
