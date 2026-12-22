import { describe, expect, it } from "vitest";
import { z } from "zod";
import { PolicyBlockedError } from "../../src/policy/guard.js";
import { ToolRegistry, type Tool } from "../../src/tools.js";
import { AddressSchema, UsdcAmount, formatUsdc, parseUsdc } from "../../src/units.js";

const calls: unknown[] = [];
const send: Tool = {
  name: "send",
  description: "test tool",
  args: z.object({ to: AddressSchema, amountUsdc: UsdcAmount }),
  run: (args) => {
    calls.push(args);
    return Promise.resolve({ sent: true });
  },
};
const failing = (error: Error): Tool => ({ name: "fail", description: "", args: z.object({}), run: () => Promise.reject(error) });

describe("ToolRegistry", () => {
  const registry = new ToolRegistry([send]);

  it("validates and normalises arguments before running", async () => {
    calls.length = 0;
    const result = await registry.invoke("send", { to: "0x8dc1e48534c193ead11976b95c3f08984eb6d010", amountUsdc: " 2.5 " });
    expect(result).toEqual({ ok: true, result: { sent: true } });
    expect(calls).toEqual([{ to: "0x8dC1e48534C193Ead11976B95C3f08984eB6D010", amountUsdc: "2.5" }]);
  });

  it.each([
    ["exponent", { to: "0x8dC1e48534C193Ead11976B95C3f08984eB6D010", amountUsdc: "1e3" }],
    ["negative", { to: "0x8dC1e48534C193Ead11976B95C3f08984eB6D010", amountUsdc: "-1" }],
    ["7 decimals", { to: "0x8dC1e48534C193Ead11976B95C3f08984eB6D010", amountUsdc: "1.1234567" }],
    ["number type", { to: "0x8dC1e48534C193Ead11976B95C3f08984eB6D010", amountUsdc: 5 }],
    ["short address", { to: "0x1234", amountUsdc: "1" }],
    ["missing field", { amountUsdc: "1" }],
  ])("rejects bad input (%s) without running the tool", async (_case, args) => {
    calls.length = 0;
    const result = await registry.invoke("send", args);
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/^invalid arguments/) as string });
    expect(calls).toEqual([]);
  });

  it("reports unknown tools", async () => {
    expect(await registry.invoke("drain_wallet", {})).toEqual({ ok: false, error: 'unknown tool "drain_wallet"' });
  });

  it("finds a policy block however deeply it is wrapped", async () => {
    const wrapped = new Error("Failed to create payment payload", { cause: new Error("aborted", { cause: new PolicyBlockedError("payment_cap", "too expensive") }) });
    expect(await new ToolRegistry([failing(wrapped)]).invoke("fail", {})).toEqual({ ok: false, blockedBy: "payment_cap", error: "too expensive" });
  });

  it("turns other errors into short observations", async () => {
    const result = await new ToolRegistry([failing(new Error("x".repeat(1_000)))]).invoke("fail", {});
    expect(result.ok ? 0 : result.error.length).toBe(400);
  });
});

describe("USDC units", () => {
  it("round-trips exact amounts", () => {
    expect(parseUsdc("2.5")).toBe(2_500_000n);
    expect(parseUsdc("0.000001")).toBe(1n);
    expect(formatUsdc(8_000_000n)).toBe("8");
    expect(formatUsdc(10_000n)).toBe("0.01");
  });

  it("refuses anything that is not a plain decimal", () => {
    for (const bad of ["", "1e6", "0x10", "1,000", "01", ".5", "1.", "NaN"]) expect(() => parseUsdc(bad)).toThrow();
  });
});
