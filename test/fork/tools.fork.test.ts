import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Address } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { usdcAbi, vaultAbi } from "../../src/abi.js";
import type { DecisionRecord } from "../../src/policy/decisions.js";
import type { Approver } from "../../src/policy/guard.js";
import { DAY_MS } from "../../src/policy/ledger.js";
import { formatUsdc } from "../../src/units.js";
import { agentOnFork, startFork, type Fork } from "../helpers/fork.js";
import { DEAD, DEPLOYER, VAULT, testPolicy, usdc } from "../helpers/policy.js";

function decisions(dataDir: string): DecisionRecord[] {
  return readFileSync(join(dataDir, "decisions.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as DecisionRecord);
}

describe("wallet tools on a Base Sepolia fork", () => {
  let fork: Fork;
  const nonce = (address: Address) => fork.chain.getTransactionCount({ address });
  const withdrawable = (address: Address) => fork.chain.readContract({ address: VAULT, abi: vaultAbi, functionName: "maxWithdraw", args: [address] });

  beforeAll(async () => {
    fork = await startFork();
  });
  afterAll(async () => {
    await fork.stop();
  });

  it("reads balances and vault state from the forked chain", async () => {
    const agent = await agentOnFork(fork, { policy: testPolicy(), usdc: usdc("8") });
    const balances = await agent.runtime.tools.invoke("get_balances", {});
    expect(balances).toEqual({
      ok: true,
      result: { address: agent.address, eth: "0.1", liquidUsdc: "8", vaultShares: "0", vaultValueUsdc: "0" },
    });

    const status = await agent.runtime.tools.invoke("vault_status", {});
    const totalAssets = await fork.chain.readContract({ address: VAULT, abi: vaultAbi, functionName: "totalAssets" });
    expect(status.ok).toBe(true);
    expect(status.ok && status.result).toMatchObject({ vault: VAULT, paused: false, feeBps: 1000, withdrawableUsdc: "0" });
    expect(status.ok && (status.result as { totalAssetsUsdc: string }).totalAssetsUsdc).toBe(formatUsdc(totalAssets));
  });

  it("deposits after an exact approval, simulating both, and counts the deposit against the cap", async () => {
    const agent = await agentOnFork(fork, { policy: testPolicy(), usdc: usdc("8") });
    const result = await agent.runtime.tools.invoke("vault_deposit", { amountUsdc: "2.5" });

    expect(result.ok).toBe(true);
    expect(result.ok && (result.result as { txHashes: string[] }).txHashes).toHaveLength(2);
    expect(await fork.usdcBalance(agent.address)).toBe(usdc("5.5"));
    // ERC-4626 rounds down in the vault's favour, so the position can read 1 unit under the deposit.
    expect(usdc("2.5") - (await withdrawable(agent.address))).toBeLessThanOrEqual(1n);
    // The approval was for exactly this deposit, so nothing is left for the vault to pull later.
    const allowance = await fork.chain.readContract({ address: testPolicy().usdc, abi: usdcAbi, functionName: "allowance", args: [agent.address, VAULT] });
    expect(allowance).toBe(0n);
    expect(agent.runtime.ledger.spentLast24h()).toBe(usdc("2.5"));
    expect(agent.runtime.guard.transactions.map((t) => t.kind)).toEqual(["approve", "deposit"]);

    const log = decisions(agent.dataDir).map((d) => `${d.stage}:${d.outcome}:${d.action.kind ?? ""}`);
    expect(log).toEqual([
      "policy:allowed:deposit",
      "policy:allowed:approve",
      "simulation:allowed:approve",
      "execution:confirmed:approve",
      "simulation:allowed:deposit",
      "execution:confirmed:deposit",
    ]);
  });

  it("withdraws back to the agent without counting it as spend", async () => {
    const agent = await agentOnFork(fork, { policy: testPolicy(), usdc: usdc("8") });
    await agent.runtime.tools.invoke("vault_deposit", { amountUsdc: "3" });
    const result = await agent.runtime.tools.invoke("vault_withdraw", { amountUsdc: "2" });

    expect(result.ok).toBe(true);
    expect(await fork.usdcBalance(agent.address)).toBe(usdc("7"));
    expect(agent.runtime.ledger.spentLast24h()).toBe(usdc("3"));
  });

  it("sends USDC to an allowlisted recipient", async () => {
    const agent = await agentOnFork(fork, { policy: testPolicy(), usdc: usdc("8") });
    const before = await fork.usdcBalance(DEPLOYER);
    const result = await agent.runtime.tools.invoke("transfer_usdc", { to: DEPLOYER, amountUsdc: "1.25" });

    expect(result.ok).toBe(true);
    expect((await fork.usdcBalance(DEPLOYER)) - before).toBe(usdc("1.25"));
    expect(await fork.usdcBalance(agent.address)).toBe(usdc("6.75"));
  });

  it("blocks a transfer to an address off the allowlist and signs nothing", async () => {
    const agent = await agentOnFork(fork, { policy: testPolicy(), usdc: usdc("8") });
    const result = await agent.runtime.tools.invoke("transfer_usdc", { to: DEAD, amountUsdc: "1" });

    expect(result).toMatchObject({ ok: false, blockedBy: "recipient_allowlist" });
    expect(await nonce(agent.address)).toBe(0);
    expect(await fork.usdcBalance(agent.address)).toBe(usdc("8"));
    expect(decisions(agent.dataDir)).toEqual([expect.objectContaining({ stage: "policy", outcome: "blocked", rule: "recipient_allowlist" })]);
  });

  it("blocks amounts over the per-transaction cap and below the reserve", async () => {
    const agent = await agentOnFork(fork, { policy: testPolicy(), usdc: usdc("4") });
    expect(await agent.runtime.tools.invoke("vault_deposit", { amountUsdc: "5.01" })).toMatchObject({ ok: false, blockedBy: "per_tx_cap" });
    // 3.5 of 4 would leave 0.5 liquid, under the 1 USDC reserve.
    expect(await agent.runtime.tools.invoke("vault_deposit", { amountUsdc: "3.5" })).toMatchObject({ ok: false, blockedBy: "reserve" });
    expect(await agent.runtime.tools.invoke("vault_deposit", { amountUsdc: "3" })).toMatchObject({ ok: true });
    expect(await fork.usdcBalance(agent.address)).toBe(usdc("1"));
  });

  it("enforces the rolling 24h cap and frees it once the window passes", async () => {
    let now = Date.now();
    const agent = await agentOnFork(fork, { policy: testPolicy({ dailyCapUsdc: "3", maxPerTxUsdc: "2" }), usdc: usdc("8"), now: () => now });
    expect(await agent.runtime.tools.invoke("vault_deposit", { amountUsdc: "2" })).toMatchObject({ ok: true });
    expect(await agent.runtime.tools.invoke("vault_deposit", { amountUsdc: "1.5" })).toMatchObject({ ok: false, blockedBy: "daily_cap" });
    expect(await agent.runtime.tools.invoke("vault_deposit", { amountUsdc: "1" })).toMatchObject({ ok: true });

    now += DAY_MS - 1;
    expect(await agent.runtime.tools.invoke("vault_deposit", { amountUsdc: "0.01" })).toMatchObject({ ok: false, blockedBy: "daily_cap" });
    now += 2;
    expect(await agent.runtime.tools.invoke("vault_deposit", { amountUsdc: "2" })).toMatchObject({ ok: true });
    expect(await fork.usdcBalance(agent.address)).toBe(usdc("3"));
  });

  it("stops at simulation when the chain would revert, before anything is signed", async () => {
    const agent = await agentOnFork(fork, { policy: testPolicy(), usdc: usdc("8") });
    const result = await agent.runtime.tools.invoke("vault_withdraw", { amountUsdc: "1" });

    expect(result).toMatchObject({ ok: false, blockedBy: "simulation" });
    expect(!result.ok && result.error).toMatch(/ERC4626ExceededMaxWithdraw/);
    expect(await nonce(agent.address)).toBe(0);
  });

  it("asks a person above the threshold and signs nothing when they decline", async () => {
    const asked: string[] = [];
    const decline: Approver = (request) => {
      asked.push(request.summary);
      return Promise.resolve({ approved: false, via: "declined in test" });
    };
    const agent = await agentOnFork(fork, { policy: testPolicy(), usdc: usdc("8"), approver: decline });

    expect(await agent.runtime.tools.invoke("vault_deposit", { amountUsdc: "3" })).toMatchObject({ ok: true });
    expect(asked).toEqual([]);
    expect(await agent.runtime.tools.invoke("vault_deposit", { amountUsdc: "3.01" })).toMatchObject({ ok: false, blockedBy: "approval" });
    expect(asked).toEqual([`deposit 3.01 USDC into vault ${VAULT}`]);
    expect(await fork.usdcBalance(agent.address)).toBe(usdc("5"));
    expect(agent.runtime.ledger.spentLast24h()).toBe(usdc("3"));
  });
});
