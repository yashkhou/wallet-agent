import type { Address } from "viem";
import type { PolicyConfig } from "../config.js";
import { formatUsdc, sameAddress } from "../units.js";

/** Everything the agent can do that moves or exposes funds. Amounts are USDC base units (6 decimals). */
export type Action =
  | { kind: "approve"; token: Address; spender: Address; amount: bigint }
  | { kind: "deposit"; vault: Address; amount: bigint }
  | { kind: "withdraw"; vault: Address; amount: bigint }
  | { kind: "transfer"; token: Address; to: Address; amount: bigint }
  | { kind: "payment"; token: Address; payTo: Address; amount: bigint; network: string };

export type Rule =
  | "amount"
  | "contract_allowlist"
  | "recipient_allowlist"
  | "network"
  | "payment_cap"
  | "per_tx_cap"
  | "daily_cap"
  | "reserve";

/** Facts read fresh before each decision. */
export interface PolicyContext {
  liquidUsdc: bigint;
  spentLast24h: bigint;
}

export type Verdict =
  | { allow: true; outflow: bigint; needsApproval: boolean }
  | { allow: false; rule: Rule; reason: string };

/** The contract the action calls (for a payment, the token the facilitator will call). */
export function targetOf(action: Action): Address {
  switch (action.kind) {
    case "deposit":
    case "withdraw":
      return action.vault;
    case "approve":
    case "transfer":
    case "payment":
      return action.token;
  }
}

/** USDC that leaves the wallet's liquid balance. Approvals and withdrawals move none. */
export function outflowOf(action: Action): bigint {
  switch (action.kind) {
    case "deposit":
    case "transfer":
    case "payment":
      return action.amount;
    case "approve":
    case "withdraw":
      return 0n;
  }
}

function counterparty(action: Action, policy: PolicyConfig): { address: Address; allowed: Address[]; role: string } | null {
  switch (action.kind) {
    case "approve":
      return { address: action.spender, allowed: policy.allowlist.spenders, role: "spender" };
    case "transfer":
      return { address: action.to, allowed: policy.allowlist.recipients, role: "recipient" };
    case "payment":
      return { address: action.payTo, allowed: policy.allowlist.payees, role: "payee" };
    case "deposit":
    case "withdraw":
      return null; // the receiver is always the agent itself; the tools never take one from the model
  }
}

const usdc = (amount: bigint) => `${formatUsdc(amount)} USDC`;

/**
 * Decides whether an action may be signed. Pure: same inputs, same verdict, so every rule is unit-tested.
 * Simulation and human approval happen afterwards in the Guard, because they need the chain and a person.
 */
export function evaluate(action: Action, ctx: PolicyContext, policy: PolicyConfig): Verdict {
  const block = (rule: Rule, reason: string): Verdict => ({ allow: false, rule, reason });
  const { limits } = policy;

  if (action.amount <= 0n) return block("amount", "amount must be greater than zero");

  const target = targetOf(action);
  if (!policy.allowlist.contracts.some((c) => sameAddress(c, target))) {
    return block("contract_allowlist", `contract ${target} is not on the allowlist`);
  }

  const party = counterparty(action, policy);
  if (party && !party.allowed.some((a) => sameAddress(a, party.address))) {
    return block("recipient_allowlist", `${party.role} ${party.address} is not on the allowlist`);
  }

  if (action.kind === "payment") {
    if (action.network !== policy.network) return block("network", `payment network ${action.network} is not ${policy.network}`);
    if (action.amount > limits.maxPaymentUsdc) {
      return block("payment_cap", `price ${usdc(action.amount)} is above the ${usdc(limits.maxPaymentUsdc)} cap for data purchases`);
    }
  }

  // An allowance is as dangerous as the transfer it permits: no unlimited approvals.
  if (action.kind === "approve" && action.amount > limits.maxPerTxUsdc) {
    return block("per_tx_cap", `approval of ${usdc(action.amount)} is above the ${usdc(limits.maxPerTxUsdc)} per-transaction cap`);
  }

  const outflow = outflowOf(action);
  if (outflow > 0n) {
    if (outflow > limits.maxPerTxUsdc) {
      return block("per_tx_cap", `${usdc(outflow)} is above the ${usdc(limits.maxPerTxUsdc)} per-transaction cap`);
    }
    if (ctx.spentLast24h + outflow > limits.dailyCapUsdc) {
      const left = limits.dailyCapUsdc > ctx.spentLast24h ? limits.dailyCapUsdc - ctx.spentLast24h : 0n;
      return block("daily_cap", `${usdc(outflow)} would pass the ${usdc(limits.dailyCapUsdc)} rolling 24h cap (${usdc(left)} left)`);
    }
    if (ctx.liquidUsdc - outflow < limits.minReserveUsdc) {
      return block(
        "reserve",
        `${usdc(outflow)} would leave ${usdc(ctx.liquidUsdc - outflow)} liquid, below the ${usdc(limits.minReserveUsdc)} reserve`,
      );
    }
  }

  return { allow: true, outflow, needsApproval: outflow > limits.approvalAboveUsdc };
}

/** A JSON-safe description of an action for logs and prompts. */
export function describeAction(action: Action): Record<string, string> {
  const { amount, ...rest } = action;
  return { ...rest, amountUsdc: formatUsdc(amount) };
}
