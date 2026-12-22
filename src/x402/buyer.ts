import type { Network } from "@x402/core/types";
import { toClientEvmSigner } from "@x402/evm";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import type { LocalAccount } from "viem";
import type { Guard } from "../policy/guard.js";

/**
 * A fetch that pays x402 invoices from the agent's wallet. Only the policy network is registered, and every
 * invoice passes the Guard (payee allowlist, price cap, daily cap, reserve, signature simulation) first.
 */
export function createPayingFetch(account: LocalAccount, guard: Guard, network: Network): typeof fetch {
  const client = new x402Client().register(network, new ExactEvmScheme(toClientEvmSigner(account)));
  guard.attachPaymentHooks(client);
  return wrapFetchWithPayment(fetch, client);
}
