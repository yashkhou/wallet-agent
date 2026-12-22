import type { x402Client } from "@x402/core/client";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { BaseError, ContractFunctionRevertedError, getAddress, isAddress, type Abi, type Address, type Hex } from "viem";
import { z } from "zod";
import { usdcAbi, vaultAbi } from "../abi.js";
import type { ChainReader, ChainWriter } from "../chain.js";
import type { PolicyConfig } from "../config.js";
import { formatUsdc } from "../units.js";
import type { DecisionLog, DecisionRecord } from "./decisions.js";
import type { SpendLedger } from "./ledger.js";
import { describeAction, evaluate, type Action } from "./policy.js";

export type OnchainAction = Exclude<Action, { kind: "payment" }>;
type PaymentAction = Extract<Action, { kind: "payment" }>;

export interface ApprovalRequest {
  summary: string;
  action: Record<string, string>;
}
export type Approver = (request: ApprovalRequest) => Promise<{ approved: boolean; via: string }>;

export interface TxRecord {
  kind: Action["kind"];
  hash: Hex;
  summary: string;
}

/** Thrown when any guard stage (policy, simulation, approval) refuses an action. Nothing was signed. */
export class PolicyBlockedError extends Error {
  constructor(
    readonly rule: string,
    reason: string,
  ) {
    super(reason);
    this.name = "PolicyBlockedError";
  }
}

export interface GuardDeps {
  policy: PolicyConfig;
  reader: ChainReader;
  writer: ChainWriter;
  ledger: SpendLedger;
  log: DecisionLog;
  approver: Approver;
  /** How long to wait for a new allowance to show up on a load-balanced RPC. */
  allowanceWaitMs?: number;
}

const Eip3009Payload = z.object({
  signature: z.string().regex(/^0x[0-9a-fA-F]+$/),
  authorization: z.object({
    from: z.string(),
    to: z.string(),
    value: z.string().regex(/^\d+$/),
    validAfter: z.string().regex(/^\d+$/),
    validBefore: z.string().regex(/^\d+$/),
    nonce: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  }),
});

export function summarize(action: Action): string {
  const amount = `${formatUsdc(action.amount)} USDC`;
  switch (action.kind) {
    case "approve":
      return `allow ${action.spender} to pull ${amount}`;
    case "deposit":
      return `deposit ${amount} into vault ${action.vault}`;
    case "withdraw":
      return `withdraw ${amount} from vault ${action.vault}`;
    case "transfer":
      return `send ${amount} to ${action.to}`;
    case "payment":
      return `pay ${amount} to ${action.payTo} for data (x402)`;
  }
}

/** One readable line from a viem error, including the decoded revert reason when there is one. */
export function explainError(error: unknown): string {
  if (error instanceof BaseError) {
    const revert = error.walk((e) => e instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError) {
      const name = revert.data?.errorName ?? revert.reason;
      if (name) return `reverted: ${name}${revert.data?.args ? `(${revert.data.args.map(String).join(", ")})` : ""}`;
    }
    return error.shortMessage;
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * The only code that signs. Every action passes, in order: the policy engine, an eth_call simulation of the
 * exact call to be signed, and (above the threshold) a human. Each step is written to decisions.jsonl.
 */
export class Guard {
  readonly transactions: TxRecord[] = [];
  readonly self: Address;

  constructor(private readonly deps: GuardDeps) {
    this.self = deps.writer.account.address;
  }

  async execute(action: OnchainAction): Promise<Hex[]> {
    const verdict = await this.check(action);
    if (verdict.needsApproval) await this.requireApproval(action);

    const hashes: Hex[] = [];
    if (action.kind === "deposit") {
      // Approve exactly this deposit, never more, and only after the deposit itself has passed the policy.
      const allowance = await this.allowance(action.vault);
      if (allowance < action.amount) {
        const approve: OnchainAction = { kind: "approve", token: this.deps.policy.usdc, spender: action.vault, amount: action.amount };
        await this.check(approve);
        hashes.push(await this.send(approve, 0n));
        await this.waitForAllowance(action.vault, action.amount);
      }
    }
    hashes.push(await this.send(action, verdict.outflow));
    return hashes;
  }

  /** Puts x402 payments through the same policy, simulation, approval and ledger as on-chain actions. */
  attachPaymentHooks(client: x402Client): void {
    let pending: { action: PaymentAction; spendId?: string } | undefined;

    // Throwing here aborts before anything is signed; the x402 client rethrows the PolicyBlockedError as the cause.
    client.onBeforePaymentCreation(async ({ selectedRequirements }) => {
      pending = undefined;
      const action = this.paymentAction(selectedRequirements);
      const verdict = await this.check(action);
      if (verdict.needsApproval) await this.requireApproval(action);
      pending = { action };
    });

    client.onAfterPaymentCreation(async ({ paymentPayload }) => {
      if (!pending) throw new PolicyBlockedError("policy", "payment was signed without a policy decision");
      await this.simulatePayment(pending.action, paymentPayload);
      pending.spendId = this.deps.ledger.reserve("payment", pending.action.amount);
    });

    client.onPaymentResponse(({ settleResponse, paymentRequired }) => {
      if (!pending?.spendId) return Promise.resolve();
      const { action, spendId } = pending;
      pending = undefined;
      const described = describeAction(action);
      if (settleResponse?.success) {
        this.deps.ledger.confirm(spendId, settleResponse.transaction);
        this.record({ stage: "execution", outcome: "confirmed", action: described, reason: "settled by facilitator", txHash: settleResponse.transaction });
        this.transactions.push({ kind: "payment", hash: settleResponse.transaction as Hex, summary: summarize(action) });
      } else if (settleResponse || paymentRequired) {
        this.deps.ledger.release(spendId);
        const reason = settleResponse?.errorReason ?? paymentRequired?.error ?? "payment rejected";
        this.record({ stage: "execution", outcome: "failed", action: described, reason });
      }
      // With neither, the outcome is unknown: the spend stays pending and keeps counting against the cap.
      return Promise.resolve();
    });
  }

  private async check(action: Action) {
    const ctx = { liquidUsdc: await this.liquidUsdc(), spentLast24h: this.deps.ledger.spentLast24h() };
    const verdict = evaluate(action, ctx, this.deps.policy);
    const described = describeAction(action);
    if (!verdict.allow) {
      this.record({ stage: "policy", outcome: "blocked", action: described, rule: verdict.rule, reason: verdict.reason });
      throw new PolicyBlockedError(verdict.rule, verdict.reason);
    }
    const reason = verdict.needsApproval ? "within policy; above the approval threshold" : "within policy";
    this.record({ stage: "policy", outcome: "allowed", action: described, reason });
    return verdict;
  }

  private async requireApproval(action: Action): Promise<void> {
    const described = describeAction(action);
    const { approved, via } = await this.deps.approver({ summary: summarize(action), action: described });
    this.record({ stage: "approval", outcome: approved ? "approved" : "declined", action: described, rule: "approval", reason: via });
    if (!approved) throw new PolicyBlockedError("approval", `needs human approval: ${via}`);
  }

  private async send(action: OnchainAction, outflow: bigint): Promise<Hex> {
    const described = describeAction(action);
    let request;
    try {
      ({ request } = await this.deps.reader.simulateContract({ ...this.callFor(action), account: this.deps.writer.account }));
    } catch (error) {
      const reason = explainError(error);
      this.record({ stage: "simulation", outcome: "blocked", action: described, rule: "simulation", reason });
      throw new PolicyBlockedError("simulation", `simulation failed: ${reason}`);
    }
    this.record({ stage: "simulation", outcome: "allowed", action: described, reason: "eth_call succeeded" });

    const spendId = outflow > 0n ? this.deps.ledger.reserve(action.kind, outflow) : undefined;
    let hash: Hex;
    try {
      hash = await this.deps.writer.writeContract(request);
    } catch (error) {
      if (spendId) this.deps.ledger.release(spendId);
      this.record({ stage: "execution", outcome: "failed", action: described, reason: `not broadcast: ${explainError(error)}` });
      throw error;
    }
    let receipt;
    try {
      receipt = await this.deps.reader.waitForTransactionReceipt({ hash });
    } catch (error) {
      // The transaction may still land, so its spend stays pending and keeps counting against the cap.
      this.record({ stage: "execution", outcome: "failed", action: described, reason: `no receipt yet: ${explainError(error)}`, txHash: hash });
      throw error;
    }
    if (receipt.status !== "success") {
      if (spendId) this.deps.ledger.release(spendId);
      this.record({ stage: "execution", outcome: "failed", action: described, reason: "reverted on chain", txHash: hash });
      throw new Error(`transaction ${hash} reverted`);
    }
    if (spendId) this.deps.ledger.confirm(spendId, hash);
    this.record({ stage: "execution", outcome: "confirmed", action: described, reason: "mined", txHash: hash });
    this.transactions.push({ kind: action.kind, hash, summary: summarize(action) });
    return hash;
  }

  /** The exact call each action signs. The receiver of vault calls is always the agent itself. */
  private callFor(action: OnchainAction): { address: Address; abi: Abi; functionName: string; args: readonly unknown[] } {
    switch (action.kind) {
      case "approve":
        return { address: action.token, abi: usdcAbi, functionName: "approve", args: [action.spender, action.amount] };
      case "transfer":
        return { address: action.token, abi: usdcAbi, functionName: "transfer", args: [action.to, action.amount] };
      case "deposit":
        return { address: action.vault, abi: vaultAbi, functionName: "deposit", args: [action.amount, this.self] };
      case "withdraw":
        return { address: action.vault, abi: vaultAbi, functionName: "withdraw", args: [action.amount, this.self, this.self] };
    }
  }

  private paymentAction(requirements: PaymentRequirements): PaymentAction {
    const { asset, payTo, amount, network } = requirements;
    if (!isAddress(asset) || !isAddress(payTo) || !/^\d+$/.test(amount)) {
      const reason = "seller sent malformed payment terms";
      this.record({ stage: "policy", outcome: "blocked", action: { kind: "payment", asset, payTo, amount, network }, rule: "payment_terms", reason });
      throw new PolicyBlockedError("payment_terms", reason);
    }
    return { kind: "payment", token: getAddress(asset), payTo: getAddress(payTo), amount: BigInt(amount), network };
  }

  /** The signed authorization must be exactly the approved payment, and USDC must accept it, before it leaves. */
  private async simulatePayment(action: PaymentAction, payload: PaymentPayload): Promise<void> {
    const described = describeAction(action);
    const fail = (reason: string): never => {
      this.record({ stage: "simulation", outcome: "blocked", action: described, rule: "simulation", reason });
      throw new PolicyBlockedError("simulation", reason);
    };
    const parsed = Eip3009Payload.safeParse(payload.payload);
    if (!parsed.success) return fail("payment payload is not an EIP-3009 authorization");
    const { authorization: auth, signature } = parsed.data;
    if (!isAddress(auth.from) || !isAddress(auth.to)) return fail("authorization has a malformed address");
    if (getAddress(auth.from) !== this.self || getAddress(auth.to) !== action.payTo || BigInt(auth.value) !== action.amount) {
      return fail("signed authorization does not match the approved payment");
    }
    try {
      await this.deps.reader.simulateContract({
        address: action.token,
        abi: usdcAbi,
        functionName: "transferWithAuthorization",
        args: [this.self, action.payTo, action.amount, BigInt(auth.validAfter), BigInt(auth.validBefore), auth.nonce as Hex, signature as Hex],
        account: this.self,
      });
    } catch (error) {
      return fail(`settlement would fail: ${explainError(error)}`);
    }
    this.record({ stage: "simulation", outcome: "allowed", action: described, reason: "transferWithAuthorization eth_call succeeded" });
  }

  private async liquidUsdc(): Promise<bigint> {
    return this.deps.reader.readContract({ address: this.deps.policy.usdc, abi: usdcAbi, functionName: "balanceOf", args: [this.self] });
  }

  private async allowance(spender: Address): Promise<bigint> {
    return this.deps.reader.readContract({ address: this.deps.policy.usdc, abi: usdcAbi, functionName: "allowance", args: [this.self, spender] });
  }

  private async waitForAllowance(spender: Address, amount: bigint): Promise<void> {
    const deadline = Date.now() + (this.deps.allowanceWaitMs ?? 20_000);
    while ((await this.allowance(spender)) < amount) {
      if (Date.now() > deadline) throw new Error("approval mined but the RPC still shows the old allowance");
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }

  private record(entry: DecisionRecord): void {
    this.deps.log.append(entry);
  }
}
