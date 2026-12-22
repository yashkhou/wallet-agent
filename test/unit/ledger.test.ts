import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { DAY_MS, SpendLedger } from "../../src/policy/ledger.js";

describe("SpendLedger", () => {
  let path: string;
  let clock: number;
  let ledger: SpendLedger;

  beforeEach(() => {
    path = join(mkdtempSync(join(tmpdir(), "ledger-")), "state.json");
    clock = Date.UTC(2026, 11, 22, 12);
    ledger = new SpendLedger(path, () => clock);
  });

  it("starts at zero with no state file", () => {
    expect(ledger.spentLast24h()).toBe(0n);
  });

  it("counts pending and confirmed spends, not failed ones", () => {
    const a = ledger.reserve("deposit", 2_000_000n);
    const b = ledger.reserve("transfer", 1_000_000n);
    ledger.reserve("payment", 10_000n); // stays pending, as after a crash mid-send
    ledger.confirm(a, "0xaa");
    ledger.release(b);
    expect(ledger.spentLast24h()).toBe(2_010_000n);
  });

  it("rolls spends off exactly 24h later", () => {
    ledger.reserve("deposit", 5_000_000n);
    clock += 6 * 60 * 60 * 1000;
    ledger.reserve("deposit", 3_000_000n);

    clock += DAY_MS - 6 * 60 * 60 * 1000 - 1; // 1 ms before the first spend expires
    expect(ledger.spentLast24h()).toBe(8_000_000n);
    clock += 1; // the first spend is now exactly 24h old
    expect(ledger.spentLast24h()).toBe(3_000_000n);
    clock += 6 * 60 * 60 * 1000;
    expect(ledger.spentLast24h()).toBe(0n);
  });

  it("persists across instances (state.json)", () => {
    ledger.reserve("deposit", 4_000_000n);
    expect(new SpendLedger(path, () => clock).spentLast24h()).toBe(4_000_000n);
  });

  it("prunes entries older than two days when it writes", () => {
    ledger.reserve("deposit", 1n);
    clock += 3 * DAY_MS;
    ledger.reserve("deposit", 2n);
    const state = JSON.parse(readFileSync(path, "utf8")) as { spends: unknown[] };
    expect(state.spends).toHaveLength(1);
  });

  it("refuses a corrupt state file instead of resetting the cap", () => {
    writeFileSync(path, JSON.stringify({ version: 1, spends: [{ amount: "lots" }] }));
    expect(() => ledger.spentLast24h()).toThrow(/corrupt/);
  });

  it("rejects an unknown spend id", () => {
    expect(() => {
      ledger.confirm("nope", "0x1");
    }).toThrow(/unknown spend/);
  });
});
