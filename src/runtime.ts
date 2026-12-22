import { join } from "node:path";
import type { LocalAccount } from "viem";
import { assertChainId, createClients, type ChainReader } from "./chain.js";
import type { PolicyConfig } from "./config.js";
import { DecisionLog } from "./policy/decisions.js";
import { Guard, type Approver } from "./policy/guard.js";
import { SpendLedger } from "./policy/ledger.js";
import { createWalletTools, type ToolRegistry } from "./tools.js";
import { createPayingFetch } from "./x402/buyer.js";

export interface RuntimeOptions {
  account: LocalAccount;
  policy: PolicyConfig;
  rpcUrl: string;
  dataDir: string;
  reportUrl: string;
  approver: Approver;
  /** Time source for the spend ledger and decision log (tests move it forward). */
  now?: () => number;
}

export interface Runtime {
  policy: PolicyConfig;
  reader: ChainReader;
  guard: Guard;
  ledger: SpendLedger;
  tools: ToolRegistry;
  paths: { state: string; decisions: string; runs: string };
}

/** Wires the wallet, the guard and the tools. Refuses an RPC that serves a different chain than the policy. */
export async function createRuntime(options: RuntimeOptions): Promise<Runtime> {
  const { account, policy, dataDir } = options;
  const { publicClient, walletClient } = createClients(options.rpcUrl, account);
  await assertChainId(publicClient, policy.chainId);

  const paths = { state: join(dataDir, "state.json"), decisions: join(dataDir, "decisions.jsonl"), runs: join(dataDir, "runs") };
  const ledger = new SpendLedger(paths.state, options.now);
  const log = new DecisionLog(paths.decisions, options.now);
  const guard = new Guard({ policy, reader: publicClient, writer: walletClient, ledger, log, approver: options.approver });
  const payingFetch = createPayingFetch(account, guard, policy.network);
  const tools = createWalletTools({ policy, reader: publicClient, guard, payingFetch, reportUrl: options.reportUrl });
  return { policy, reader: publicClient, guard, ledger, tools, paths };
}
