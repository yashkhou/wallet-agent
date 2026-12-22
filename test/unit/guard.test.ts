import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { x402Client } from "@x402/core/client";
import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";
import { toClientEvmSigner } from "@x402/evm";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import type { ChainReader, ChainWriter } from "../../src/chain.js";
import type { PolicyConfig } from "../../src/config.js";
import { DecisionLog, type DecisionRecord } from "../../src/policy/decisions.js";
import { Guard, PolicyBlockedError, type Approver } from "../../src/policy/guard.js";
import { SpendLedger } from "../../src/policy/ledger.js";
import { DEAD, DEPLOYER, USDC, VAULT, testPolicy, usdc } from "../helpers/policy.js";

const account = privateKeyToAccount(generatePrivateKey());

interface FakeChainOptions {
  liquid?: bigint;
  allowance?: bigint;
  simulateError?: Error;
  receipt?: "success" | "reverted";
}

/** Just enough of viem's clients for the Guard, recording every simulation and send. */
function setup(options: FakeChainOptions = {}, approver: Approver = () => Promise.resolve({ approved: true, via: "test" }), policy: PolicyConfig = testPolicy()) {
  const events: string[] = [];
  let allowance = options.allowance ?? 0n;
  let nonce = 0;
  const reader = {
    readContract: ({ functionName }: { functionName: string }) => Promise.resolve(functionName === "balanceOf" ? (options.liquid ?? usdc("8")) : allowance),
    simulateContract: (call: { functionName: string; args: readonly unknown[] }) => {
      events.push(`simulate:${call.functionName}`);
      return options.simulateError ? Promise.reject(options.simulateError) : Promise.resolve({ request: call });
    },
    waitForTransactionReceipt: () => Promise.resolve({ status: options.receipt ?? "success" }),
  };
  const writer = {
    account,
    writeContract: (request: { functionName: string; args: readonly unknown[] }) => {
      events.push(`send:${request.functionName}(${request.args.map(String).join(",")})`);
      if (request.functionName === "approve") allowance = request.args[1] as bigint;
      return Promise.resolve(`0x${(++nonce).toString(16).padStart(64, "0")}`);
    },
  };
  const dir = mkdtempSync(join(tmpdir(), "guard-"));
  const ledger = new SpendLedger(join(dir, "state.json"));
  const log = new DecisionLog(join(dir, "decisions.jsonl"));
  const guard = new Guard({
    policy,
    reader: reader as unknown as ChainReader,
    writer: writer as unknown as ChainWriter,
    ledger,
    log,
    approver,
    allowanceWaitMs: 0,
  });
  const decisions = () =>
    readFileSync(join(dir, "decisions.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as DecisionRecord);
  return { guard, events, ledger, decisions };
}

const self = account.address;

describe("Guard.execute", () => {
  it("approves exactly the deposit amount, then deposits to the agent itself", async () => {
    const { guard, events, ledger } = setup();
    const hashes = await guard.execute({ kind: "deposit", vault: VAULT, amount: usdc("2") });
    expect(events).toEqual([
      "simulate:approve",
      `send:approve(${VAULT},2000000)`,
      "simulate:deposit",
      `send:deposit(2000000,${self})`,
    ]);
    expect(hashes).toHaveLength(2);
    expect(ledger.spentLast24h()).toBe(usdc("2"));
    expect(guard.transactions.map((t) => t.kind)).toEqual(["approve", "deposit"]);
  });

  it("skips the approval when the allowance already covers the deposit", async () => {
    const { guard, events } = setup({ allowance: usdc("5") });
    await guard.execute({ kind: "deposit", vault: VAULT, amount: usdc("2") });
    expect(events).toEqual(["simulate:deposit", `send:deposit(2000000,${self})`]);
  });

  it("withdraws to the agent itself and counts no outflow", async () => {
    const { guard, events, ledger } = setup();
    await guard.execute({ kind: "withdraw", vault: VAULT, amount: usdc("2") });
    expect(events).toEqual(["simulate:withdraw", `send:withdraw(2000000,${self},${self})`]);
    expect(ledger.spentLast24h()).toBe(0n);
  });

  it("signs nothing when the policy blocks, and logs the rule", async () => {
    const { guard, events, ledger, decisions } = setup();
    await expect(guard.execute({ kind: "transfer", token: USDC, to: DEAD, amount: usdc("1") })).rejects.toMatchObject({
      name: "PolicyBlockedError",
      rule: "recipient_allowlist",
    });
    expect(events).toEqual([]);
    expect(ledger.spentLast24h()).toBe(0n);
    expect(decisions()).toEqual([expect.objectContaining({ stage: "policy", outcome: "blocked", rule: "recipient_allowlist" })]);
  });

  it("signs nothing when the simulation fails", async () => {
    const { guard, events, ledger, decisions } = setup({ allowance: usdc("5"), simulateError: new Error("execution reverted: EnforcedPause()") });
    await expect(guard.execute({ kind: "deposit", vault: VAULT, amount: usdc("1") })).rejects.toMatchObject({ rule: "simulation" });
    expect(events).toEqual(["simulate:deposit"]);
    expect(ledger.spentLast24h()).toBe(0n);
    expect(decisions().at(-1)).toMatchObject({ stage: "simulation", outcome: "blocked", reason: expect.stringContaining("EnforcedPause") as string });
  });

  it("asks a person above the threshold and signs nothing if they decline", async () => {
    const asked: string[] = [];
    const decline: Approver = ({ summary }) => {
      asked.push(summary);
      return Promise.resolve({ approved: false, via: "declined in test" });
    };
    const { guard, events, decisions } = setup({ liquid: usdc("10") }, decline);
    await expect(guard.execute({ kind: "deposit", vault: VAULT, amount: usdc("4") })).rejects.toMatchObject({ rule: "approval" });
    expect(asked).toEqual([`deposit 4 USDC into vault ${VAULT}`]);
    expect(events).toEqual([]);
    expect(decisions().at(-1)).toMatchObject({ stage: "approval", outcome: "declined" });
  });

  it("does not ask below the threshold", async () => {
    const neverAsk: Approver = () => Promise.reject(new Error("should not be asked"));
    const { guard } = setup({ allowance: usdc("5") }, neverAsk);
    await expect(guard.execute({ kind: "deposit", vault: VAULT, amount: usdc("3") })).resolves.toHaveLength(1);
  });

  it("releases the spend when the transaction reverts on chain", async () => {
    const { guard, ledger, decisions } = setup({ allowance: usdc("5"), receipt: "reverted" });
    await expect(guard.execute({ kind: "deposit", vault: VAULT, amount: usdc("1") })).rejects.toThrow(/reverted/);
    expect(ledger.spentLast24h()).toBe(0n);
    expect(decisions().at(-1)).toMatchObject({ stage: "execution", outcome: "failed" });
  });

  it("never grants an allowance to a spender off the allowlist, even for a deposit the policy allows", async () => {
    const base = testPolicy();
    const { guard, events, ledger, decisions } = setup({}, undefined, { ...base, allowlist: { ...base.allowlist, spenders: [] } });
    await expect(guard.execute({ kind: "deposit", vault: VAULT, amount: usdc("2") })).rejects.toMatchObject({ rule: "recipient_allowlist" });
    expect(events).toEqual([]);
    expect(ledger.spentLast24h()).toBe(0n);
    expect(decisions().map((d) => `${d.outcome}:${d.action.kind ?? ""}`)).toEqual(["allowed:deposit", "blocked:approve"]);
  });

  it("checks the reserve against the live balance", async () => {
    const { guard, events } = setup({ liquid: usdc("1.5") });
    await expect(guard.execute({ kind: "transfer", token: USDC, to: DEPLOYER, amount: usdc("1") })).rejects.toMatchObject({ rule: "reserve" });
    expect(events).toEqual([]);
  });
});

describe("Guard payment hooks (x402)", () => {
  const paymentRequired = (payTo: string, amount: string): PaymentRequired => ({
    x402Version: 2,
    resource: { url: "http://seller.test/vault-report", description: "report", mimeType: "application/json" },
    accepts: [
      {
        scheme: "exact",
        network: "eip155:84532",
        asset: USDC,
        amount,
        payTo,
        maxTimeoutSeconds: 60,
        extra: { name: "USDC", version: "2" },
      },
    ],
  });

  function payingClient(options: FakeChainOptions = {}) {
    const env = setup(options);
    const client = new x402Client().register("eip155:84532", new ExactEvmScheme(toClientEvmSigner(account)));
    env.guard.attachPaymentHooks(client);
    return { ...env, client };
  }

  it("signs an allowlisted payment, simulates transferWithAuthorization and reserves the spend", async () => {
    const { client, events, ledger } = payingClient();
    const payload = await client.createPaymentPayload(paymentRequired(DEPLOYER, "10000"));
    expect(payload.payload).toMatchObject({ authorization: { from: self, to: DEPLOYER, value: "10000" } });
    expect(events).toEqual(["simulate:transferWithAuthorization"]);
    expect(ledger.spentLast24h()).toBe(10_000n);
  });

  it("refuses to sign for a payee that is not allowlisted", async () => {
    const { client, events, ledger } = payingClient();
    const error = await client.createPaymentPayload(paymentRequired(DEAD, "10000")).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PolicyBlockedError);
    expect(error).toMatchObject({ rule: "recipient_allowlist" });
    expect(events).toEqual([]);
    expect(ledger.spentLast24h()).toBe(0n);
  });

  it("refuses an overpriced invoice", async () => {
    const { client } = payingClient();
    await expect(client.createPaymentPayload(paymentRequired(DEPLOYER, "1000000"))).rejects.toMatchObject({ rule: "payment_cap" });
  });

  it.each([
    ["a larger amount", (r: PaymentRequirements) => ({ ...r, amount: (BigInt(r.amount) * 100n).toString() })],
    ["a different payee", (r: PaymentRequirements) => ({ ...r, payTo: DEAD })],
  ])("holds back a signature for %s than the one approved", async (_, tamper) => {
    const env = setup();
    // A buggy or hostile signer that signs something other than the invoice the policy approved.
    class TamperingScheme extends ExactEvmScheme {
      override createPaymentPayload(...[version, requirements, context]: Parameters<ExactEvmScheme["createPaymentPayload"]>) {
        return super.createPaymentPayload(version, tamper(requirements), context);
      }
    }
    const client = new x402Client().register("eip155:84532", new TamperingScheme(toClientEvmSigner(account)));
    env.guard.attachPaymentHooks(client);
    await expect(client.createPaymentPayload(paymentRequired(DEPLOYER, "10000"))).rejects.toMatchObject({ rule: "simulation" });
    expect(env.events).toEqual([]);
    expect(env.ledger.spentLast24h()).toBe(0n);
    expect(env.decisions().at(-1)).toMatchObject({ stage: "simulation", outcome: "blocked", reason: "signed authorization does not match the approved payment" });
  });

  it("holds back a signed payment that would not settle", async () => {
    const { client, ledger } = payingClient({ simulateError: new Error("FiatTokenV2: invalid signature") });
    await expect(client.createPaymentPayload(paymentRequired(DEPLOYER, "10000"))).rejects.toMatchObject({ rule: "simulation" });
    expect(ledger.spentLast24h()).toBe(0n);
  });
});
