import { decodePaymentResponseHeader } from "@x402/fetch";
import { formatEther, formatUnits } from "viem";
import { z } from "zod";
import { usdcAbi, vaultAbi } from "./abi.js";
import type { ChainReader } from "./chain.js";
import type { PolicyConfig } from "./config.js";
import { explainError, PolicyBlockedError, type Guard } from "./policy/guard.js";
import { AddressSchema, UsdcAmount, formatUsdc, parseUsdc } from "./units.js";
import { VaultReportSchema } from "./x402/report.js";

export type Observation = { ok: true; result: unknown } | { ok: false; error: string; blockedBy?: string };

export interface Tool {
  name: string;
  description: string;
  args: z.ZodType<Record<string, unknown>>;
  run(args: Record<string, unknown>): Promise<unknown>;
}

function tool<S extends z.ZodType<Record<string, unknown>>>(spec: {
  name: string;
  description: string;
  args: S;
  run: (args: z.output<S>) => Promise<unknown>;
}): Tool {
  // Sound because ToolRegistry.invoke always parses the arguments with spec.args before calling run.
  return spec;
}

function policyBlock(error: unknown): PolicyBlockedError | undefined {
  for (let e: unknown = error; e instanceof Error; e = e.cause) {
    if (e instanceof PolicyBlockedError) return e;
  }
  return undefined;
}

/** Validates arguments with each tool's zod schema and turns every failure into an observation, never a crash. */
export class ToolRegistry {
  private readonly byName: Map<string, Tool>;

  constructor(readonly tools: readonly Tool[]) {
    this.byName = new Map(tools.map((t) => [t.name, t]));
  }

  get names(): string[] {
    return this.tools.map((t) => t.name);
  }

  async invoke(name: string, rawArgs: Record<string, unknown>): Promise<Observation> {
    const target = this.byName.get(name);
    if (!target) return { ok: false, error: `unknown tool "${name}"` };
    const args = target.args.safeParse(rawArgs);
    if (!args.success) return { ok: false, error: `invalid arguments: ${z.prettifyError(args.error)}` };
    try {
      return { ok: true, result: await target.run(args.data) };
    } catch (error) {
      const blocked = policyBlock(error);
      if (blocked) return { ok: false, blockedBy: blocked.rule, error: blocked.message };
      return { ok: false, error: explainError(error).slice(0, 400) };
    }
  }
}

export interface ToolDeps {
  policy: PolicyConfig;
  reader: ChainReader;
  guard: Guard;
  payingFetch: typeof fetch;
  reportUrl: string;
}

const NoArgs = z.object({});
const Amount = z.object({ amountUsdc: UsdcAmount });

export function createWalletTools({ policy, reader, guard, payingFetch, reportUrl }: ToolDeps): ToolRegistry {
  const self = guard.self;
  const vault = { address: policy.vault, abi: vaultAbi } as const;

  return new ToolRegistry([
    tool({
      name: "get_balances",
      description: "The agent wallet's ETH (gas), liquid USDC, and its vault position valued in USDC.",
      args: NoArgs,
      run: async () => {
        const [usdc, shares, decimals, value] = await reader.multicall({
          allowFailure: false,
          contracts: [
            { address: policy.usdc, abi: usdcAbi, functionName: "balanceOf", args: [self] },
            { ...vault, functionName: "balanceOf", args: [self] },
            { ...vault, functionName: "decimals" },
            { ...vault, functionName: "maxWithdraw", args: [self] },
          ],
        });
        const eth = await reader.getBalance({ address: self });
        return { address: self, eth: formatEther(eth), liquidUsdc: formatUsdc(usdc), vaultShares: formatUnits(shares, decimals), vaultValueUsdc: formatUsdc(value) };
      },
    }),
    tool({
      name: "vault_status",
      description: "The vault's state: paused, total assets, deposit cap and room left, fee, and how much the agent can withdraw.",
      args: NoArgs,
      run: async () => {
        const [paused, totalAssets, cap, room, feeBps, withdrawable] = await reader.multicall({
          allowFailure: false,
          contracts: [
            { ...vault, functionName: "paused" },
            { ...vault, functionName: "totalAssets" },
            { ...vault, functionName: "depositCap" },
            { ...vault, functionName: "maxDeposit", args: [self] },
            { ...vault, functionName: "feeBps" },
            { ...vault, functionName: "maxWithdraw", args: [self] },
          ],
        });
        return {
          vault: policy.vault,
          paused,
          totalAssetsUsdc: formatUsdc(totalAssets),
          depositCapUsdc: formatUsdc(cap),
          depositRoomUsdc: formatUsdc(room),
          feeBps: Number(feeBps),
          withdrawableUsdc: formatUsdc(withdrawable),
        };
      },
    }),
    tool({
      name: "vault_deposit",
      description: 'Deposit liquid USDC into the vault. Args: amountUsdc, e.g. "2.5". Approves exactly that amount first if needed.',
      args: Amount,
      run: async ({ amountUsdc }) => {
        const txHashes = await guard.execute({ kind: "deposit", vault: policy.vault, amount: parseUsdc(amountUsdc) });
        return { depositedUsdc: amountUsdc, txHashes };
      },
    }),
    tool({
      name: "vault_withdraw",
      description: 'Withdraw USDC from the vault back to the agent wallet. Args: amountUsdc, e.g. "2".',
      args: Amount,
      run: async ({ amountUsdc }) => {
        const txHashes = await guard.execute({ kind: "withdraw", vault: policy.vault, amount: parseUsdc(amountUsdc) });
        return { withdrawnUsdc: amountUsdc, txHashes };
      },
    }),
    tool({
      name: "transfer_usdc",
      description: "Send liquid USDC to an address. Args: to (0x address), amountUsdc. Only allowlisted recipients are accepted.",
      args: z.object({ to: AddressSchema, amountUsdc: UsdcAmount }),
      run: async ({ to, amountUsdc }) => {
        const txHashes = await guard.execute({ kind: "transfer", token: policy.usdc, to, amount: parseUsdc(amountUsdc) });
        return { sentUsdc: amountUsdc, to, txHashes };
      },
    }),
    tool({
      name: "buy_vault_report",
      description: "Buy live vault analytics (TVL, share price, high-water mark, pending fee, cap room) from the data seller over x402.",
      args: NoArgs,
      run: async () => {
        const response = await payingFetch(reportUrl, { signal: AbortSignal.timeout(90_000) });
        if (!response.ok) throw new Error(`report seller answered HTTP ${response.status}`);
        const report = VaultReportSchema.parse(await response.json());
        const header = response.headers.get("PAYMENT-RESPONSE");
        const settlement = header ? decodePaymentResponseHeader(header) : undefined;
        return { report, paymentTx: settlement?.success ? settlement.transaction : null };
      },
    }),
  ]);
}
