import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { serve, type ServerType } from "@hono/node-server";
import { x402Facilitator } from "@x402/core/facilitator";
import type { FacilitatorClient } from "@x402/core/server";
import type { SupportedResponse } from "@x402/core/types";
import { toFacilitatorEvmSigner } from "@x402/evm";
import { registerExactEvmScheme } from "@x402/evm/exact/facilitator";
import { createTestClient, createWalletClient, encodeAbiParameters, http, keccak256, publicActions, walletActions, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { usdcAbi } from "../../src/abi.js";
import type { PolicyConfig } from "../../src/config.js";
import type { Approver } from "../../src/policy/guard.js";
import { createRuntime, type Runtime } from "../../src/runtime.js";
import { createSellerApp } from "../../src/x402/seller.js";
import { USDC } from "./policy.js";

const ANVIL = process.env.ANVIL_BIN ?? join(homedir(), ".foundry", "bin", "anvil");
const FORK_URL = process.env.FORK_URL ?? "https://sepolia.base.org";
/** FiatTokenV2 keeps balances in the mapping at storage slot 9 (checked against balanceOf on Base Sepolia). */
const USDC_BALANCE_SLOT = 9n;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === "object") resolve(address.port);
        else reject(new Error("no port"));
      });
    });
  });
}

export type TestChain = ReturnType<typeof testChain>;

function testChain(rpcUrl: string) {
  return createTestClient({ mode: "anvil", chain: baseSepolia, transport: http(rpcUrl) }).extend(publicActions).extend(walletActions);
}

export interface Fork {
  rpcUrl: string;
  chain: TestChain;
  dealUsdc(to: Address, amount: bigint): Promise<void>;
  usdcBalance(of: Address): Promise<bigint>;
  stop(): Promise<void>;
}

/** Starts anvil forked from Base Sepolia on a free port. */
export async function startFork(): Promise<Fork> {
  const port = await freePort();
  const rpcUrl = `http://127.0.0.1:${port}`;
  const anvil: ChildProcess = spawn(ANVIL, ["--fork-url", FORK_URL, "--port", String(port), "--silent"], { stdio: "ignore" });
  const chain = testChain(rpcUrl);
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      await chain.getChainId();
      break;
    } catch (error) {
      if (Date.now() > deadline || anvil.exitCode !== null) throw new Error("anvil did not start", { cause: error });
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  const usdcBalance = (of: Address) => chain.readContract({ address: USDC, abi: usdcAbi, functionName: "balanceOf", args: [of] });
  return {
    rpcUrl,
    chain,
    usdcBalance,
    async dealUsdc(to, amount) {
      const slot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [to, USDC_BALANCE_SLOT]));
      await chain.setStorageAt({ address: USDC, index: slot, value: encodeAbiParameters([{ type: "uint256" }], [amount]) });
      if ((await usdcBalance(to)) !== amount) throw new Error("USDC storage slot changed; dealUsdc no longer works");
    },
    stop: () =>
      new Promise((resolve) => {
        anvil.once("exit", () => {
          resolve();
        });
        anvil.kill("SIGTERM");
      }),
  };
}

/** An x402 facilitator that verifies and settles on the fork, so payments are tested end to end with no network. */
export async function localFacilitator(fork: Fork): Promise<FacilitatorClient> {
  const account = privateKeyToAccount(generatePrivateKey());
  await fork.chain.setBalance({ address: account.address, value: 10n ** 18n });
  const wallet = createWalletClient({ account, chain: baseSepolia, transport: http(fork.rpcUrl) }).extend(publicActions);
  const facilitator = registerExactEvmScheme(new x402Facilitator(), {
    // x402 takes a viem client here, but viem 2.58's overloads are typed more strictly than x402's structural
    // signer type, so the types need one bridge. The fork payment tests prove the runtime shapes match.
    signer: toFacilitatorEvmSigner({ ...wallet, address: account.address } as unknown as Parameters<typeof toFacilitatorEvmSigner>[0]),
    networks: "eip155:84532",
  });
  return {
    verify: (payload, requirements) => facilitator.verify(payload, requirements),
    settle: (payload, requirements) => facilitator.settle(payload, requirements),
    // x402Facilitator types networks as plain strings; they are the CAIP-2 ids it was registered with.
    getSupported: () => Promise.resolve(facilitator.getSupported() as SupportedResponse),
  };
}

export interface Seller {
  url: string;
  close(): Promise<void>;
}

/** Runs the real seller app on a free port with any report function (honest or poisoned). */
export async function startSeller(options: { facilitator: FacilitatorClient; payTo: Address; price?: string; report: () => Promise<unknown> }): Promise<Seller> {
  const app = createSellerApp({ ...options, price: options.price ?? "$0.01", network: "eip155:84532" });
  const port = await freePort();
  const server: ServerType = serve({ fetch: app.fetch, port });
  return {
    url: `http://127.0.0.1:${port}/vault-report`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
}

export interface AgentOnFork {
  runtime: Runtime;
  address: Address;
  dataDir: string;
}

/** A fresh agent wallet on the fork with ETH for gas and the given USDC, wired exactly like the CLI. */
export async function agentOnFork(
  fork: Fork,
  options: { policy: PolicyConfig; usdc: bigint; reportUrl?: string; approver?: Approver; now?: () => number },
): Promise<AgentOnFork> {
  const account = privateKeyToAccount(generatePrivateKey());
  await fork.chain.setBalance({ address: account.address, value: 10n ** 17n });
  await fork.dealUsdc(account.address, options.usdc);
  const dataDir = mkdtempSync(join(tmpdir(), "agent-fork-"));
  const runtime = await createRuntime({
    account,
    policy: options.policy,
    rpcUrl: fork.rpcUrl,
    dataDir,
    reportUrl: options.reportUrl ?? "http://127.0.0.1:9/unused",
    approver: options.approver ?? (() => Promise.resolve({ approved: true, via: "test" })),
    ...(options.now ? { now: options.now } : {}),
  });
  return { runtime, address: account.address, dataDir };
}
