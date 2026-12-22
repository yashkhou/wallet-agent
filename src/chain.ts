import { createPublicClient, createWalletClient, http, type Account } from "viem";
import { baseSepolia } from "viem/chains";

const transportFor = (rpcUrl: string) => http(rpcUrl, { retryCount: 3, timeout: 30_000 });

export function createReader(rpcUrl: string) {
  return createPublicClient({ chain: baseSepolia, transport: transportFor(rpcUrl) });
}

export function createClients(rpcUrl: string, account: Account) {
  return {
    publicClient: createReader(rpcUrl),
    walletClient: createWalletClient({ chain: baseSepolia, transport: transportFor(rpcUrl), account }),
  };
}

export type ChainReader = ReturnType<typeof createReader>;
export type ChainWriter = ReturnType<typeof createClients>["walletClient"];

/** Refuses to run against an RPC that serves a different chain than the policy was written for. */
export async function assertChainId(client: ChainReader, expected: number): Promise<void> {
  const actual = await client.getChainId();
  if (actual !== expected) throw new Error(`RPC serves chain ${actual}, but the policy is for chain ${expected}`);
}
