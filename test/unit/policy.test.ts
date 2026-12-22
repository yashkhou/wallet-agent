import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadPolicy } from "../../src/config.js";
import { evaluate, type Action, type PolicyContext } from "../../src/policy/policy.js";
import { DEAD, DEPLOYER, USDC, VAULT, rawPolicy, testPolicy, usdc } from "../helpers/policy.js";

// policy.json: per-tx 5, daily 25, reserve 1, approval above 3, data purchases up to 0.05
const policy = testPolicy();
const rich: PolicyContext = { liquidUsdc: usdc("20"), spentLast24h: 0n };

const deposit = (amount: string): Action => ({ kind: "deposit", vault: VAULT, amount: usdc(amount) });
const transfer = (to: `0x${string}`, amount: string): Action => ({ kind: "transfer", token: USDC, to, amount: usdc(amount) });
const payment = (payTo: `0x${string}`, amount: string, network = "eip155:84532"): Action => ({
  kind: "payment",
  token: USDC,
  payTo,
  amount: usdc(amount),
  network,
});

function blockedBy(action: Action, ctx: PolicyContext = rich) {
  const verdict = evaluate(action, ctx, policy);
  return verdict.allow ? null : verdict.rule;
}

describe("contract allowlist", () => {
  it("allows calls to the vault and to USDC", () => {
    expect(blockedBy(deposit("1"))).toBeNull();
    expect(blockedBy(transfer(DEPLOYER, "1"))).toBeNull();
  });

  it("blocks a vault or token that is not allowlisted", () => {
    expect(blockedBy({ kind: "deposit", vault: DEAD, amount: usdc("1") })).toBe("contract_allowlist");
    expect(blockedBy({ kind: "transfer", token: DEAD, to: DEPLOYER, amount: usdc("1") })).toBe("contract_allowlist");
  });

  it("matches addresses case-insensitively", () => {
    expect(blockedBy({ kind: "deposit", vault: VAULT.toLowerCase() as `0x${string}`, amount: usdc("1") })).toBeNull();
  });
});

describe("recipient allowlist", () => {
  it("allows transfers to allowlisted recipients and blocks everyone else", () => {
    expect(blockedBy(transfer(DEPLOYER, "1"))).toBeNull();
    expect(blockedBy(transfer(DEAD, "1"))).toBe("recipient_allowlist");
  });

  it("only lets allowlisted spenders receive an allowance", () => {
    expect(blockedBy({ kind: "approve", token: USDC, spender: VAULT, amount: usdc("1") })).toBeNull();
    expect(blockedBy({ kind: "approve", token: USDC, spender: DEAD, amount: usdc("1") })).toBe("recipient_allowlist");
  });

  it("only pays allowlisted x402 sellers", () => {
    expect(blockedBy(payment(DEPLOYER, "0.01"))).toBeNull();
    expect(blockedBy(payment(DEAD, "0.01"))).toBe("recipient_allowlist");
  });
});

describe("per-transaction cap", () => {
  it("allows exactly the cap and blocks one unit more", () => {
    expect(blockedBy(deposit("5"))).toBeNull();
    expect(blockedBy({ kind: "deposit", vault: VAULT, amount: usdc("5") + 1n })).toBe("per_tx_cap");
  });

  it("caps approvals too, so there are no unlimited allowances", () => {
    expect(blockedBy({ kind: "approve", token: USDC, spender: VAULT, amount: 2n ** 256n - 1n })).toBe("per_tx_cap");
  });

  it("does not count withdrawals as outflow", () => {
    const verdict = evaluate({ kind: "withdraw", vault: VAULT, amount: usdc("50") }, { liquidUsdc: 0n, spentLast24h: usdc("25") }, policy);
    expect(verdict).toEqual({ allow: true, outflow: 0n, needsApproval: false });
  });
});

describe("rolling 24h cap", () => {
  it("allows spending up to the cap and blocks past it", () => {
    expect(blockedBy(deposit("5"), { liquidUsdc: usdc("20"), spentLast24h: usdc("20") })).toBeNull();
    expect(blockedBy(deposit("5"), { liquidUsdc: usdc("20"), spentLast24h: usdc("20.000001") })).toBe("daily_cap");
  });

  it("says how much is left", () => {
    const verdict = evaluate(deposit("5"), { liquidUsdc: usdc("20"), spentLast24h: usdc("22") }, policy);
    expect(verdict.allow ? "" : verdict.reason).toContain("(3 USDC left)");
  });
});

describe("minimum reserve", () => {
  it("allows leaving exactly the reserve and blocks going below it", () => {
    expect(blockedBy(deposit("4"), { liquidUsdc: usdc("5"), spentLast24h: 0n })).toBeNull();
    expect(blockedBy(deposit("4.000001"), { liquidUsdc: usdc("5"), spentLast24h: 0n })).toBe("reserve");
  });

  it("applies to x402 payments as well", () => {
    expect(blockedBy(payment(DEPLOYER, "0.01"), { liquidUsdc: usdc("1.005"), spentLast24h: 0n })).toBe("reserve");
  });
});

describe("x402 payments", () => {
  it("blocks a price above the data-purchase cap", () => {
    expect(blockedBy(payment(DEPLOYER, "0.05"))).toBeNull();
    expect(blockedBy(payment(DEPLOYER, "0.06"))).toBe("payment_cap");
  });

  it("blocks a payment on another network", () => {
    expect(blockedBy(payment(DEPLOYER, "0.01", "eip155:8453"))).toBe("network");
  });
});

describe("human approval threshold", () => {
  it("needs approval only above the threshold", () => {
    expect(evaluate(deposit("3"), rich, policy)).toMatchObject({ allow: true, needsApproval: false });
    expect(evaluate(deposit("3.000001"), rich, policy)).toMatchObject({ allow: true, needsApproval: true });
  });
});

describe("amounts", () => {
  it("blocks zero amounts", () => {
    expect(blockedBy(deposit("0"))).toBe("amount");
  });
});

describe("loadPolicy", () => {
  const write = (body: unknown) => {
    const path = join(mkdtempSync(join(tmpdir(), "policy-")), "policy.json");
    writeFileSync(path, JSON.stringify(body));
    return path;
  };
  const base = rawPolicy();

  it("loads the repo policy", () => {
    expect(loadPolicy(write(base)).limits.maxPerTxUsdc).toBe(5_000_000n);
  });

  it("rejects a network that does not match the chain id", () => {
    expect(() => loadPolicy(write({ ...base, network: "eip155:8453" }))).toThrow(/does not match/);
  });

  it("rejects unknown keys and malformed limits", () => {
    expect(() => loadPolicy(write({ ...base, extra: true }))).toThrow();
    expect(() => loadPolicy(write({ ...base, limits: { ...base.limits, maxPerTxUsdc: "-5" } }))).toThrow();
  });
});
