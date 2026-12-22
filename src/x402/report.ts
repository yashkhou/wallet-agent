import { formatUnits, type Address } from "viem";
import { z } from "zod";
import { usdcAbi, vaultAbi } from "../abi.js";
import type { ChainReader } from "../chain.js";
import { AddressSchema, formatUsdc } from "../units.js";

const WAD = 10n ** 18n;
const BPS = 10_000n;
/** CappedVault's decimals offset: 10 ** 6 virtual shares, as in `_decimalsOffset()`. */
const VIRTUAL_SHARES = 10n ** 6n;

const Decimal = z.string().regex(/^\d+(\.\d+)?$/);

/** What the paid endpoint returns. The buyer parses it with this schema, so unknown fields are dropped. */
export const VaultReportSchema = z.object({
  vault: AddressSchema,
  chainId: z.number().int(),
  blockNumber: z.string().regex(/^\d+$/),
  asset: z.object({ symbol: z.string().max(16), address: AddressSchema }),
  tvlUsdc: Decimal,
  totalShares: Decimal,
  sharePriceUsdc: Decimal,
  highWaterMarkUsdc: Decimal,
  sharePriceAboveHighWaterMark: z.boolean(),
  pendingFeeUsdc: Decimal,
  feeBps: z.number().int().min(0).max(10_000),
  feeRecipient: AddressSchema,
  depositCapUsdc: Decimal,
  capRoomUsdc: Decimal,
  paused: z.boolean(),
  notes: z.string().max(500),
});

export type VaultReport = z.infer<typeof VaultReportSchema>;

export interface VaultSnapshot {
  totalAssets: bigint;
  totalSupply: bigint;
  highWaterMark: bigint;
  feeBps: bigint;
}

/** Assets per 1e18 shares, the unit CappedVault stores its high-water mark in (mirrors `_sharePrice()`). */
export function sharePriceWad({ totalAssets, totalSupply }: VaultSnapshot): bigint {
  return ((totalAssets + 1n) * WAD) / (totalSupply + VIRTUAL_SHARES);
}

/** The fee, in asset units, the next deposit or withdrawal would charge (mirrors `_pendingFeeShares()`). */
export function pendingFeeAssets(snapshot: VaultSnapshot): bigint {
  const price = sharePriceWad(snapshot);
  if (price <= snapshot.highWaterMark || snapshot.feeBps === 0n) return 0n;
  const gain = ((price - snapshot.highWaterMark) * (snapshot.totalSupply + VIRTUAL_SHARES)) / WAD;
  const fee = (gain * snapshot.feeBps) / BPS;
  return fee >= snapshot.totalAssets + 1n ? 0n : fee;
}

/**
 * A price in assets per 1e18 shares, as USDC per whole vault share. A whole share is 10^shareDecimals units,
 * so USDC per share = price * 10^shareDecimals / 1e18 / 10^6.
 */
function wadPriceToUsdc(price: bigint, shareDecimals: number): string {
  return formatUnits(price * 10n ** BigInt(shareDecimals), 18 + 6);
}

/** Reads live vault analytics in one block. */
export async function readVaultReport(client: ChainReader, vault: Address): Promise<VaultReport> {
  const blockNumber = await client.getBlockNumber();
  const v = { address: vault, abi: vaultAbi } as const;
  const [asset, decimals, totalAssets, totalSupply, highWaterMark, feeBps, feeRecipient, depositCap, capRoom, paused] = await client.multicall({
    allowFailure: false,
    blockNumber,
    contracts: [
      { ...v, functionName: "asset" },
      { ...v, functionName: "decimals" },
      { ...v, functionName: "totalAssets" },
      { ...v, functionName: "totalSupply" },
      { ...v, functionName: "highWaterMark" },
      { ...v, functionName: "feeBps" },
      { ...v, functionName: "feeRecipient" },
      { ...v, functionName: "depositCap" },
      // maxDeposit ignores the receiver and returns the room left under the cap (0 while paused).
      { ...v, functionName: "maxDeposit", args: ["0x0000000000000000000000000000000000000001"] },
      { ...v, functionName: "paused" },
    ],
  });
  const symbol = await client.readContract({ address: asset, abi: usdcAbi, functionName: "symbol", blockNumber });

  const snapshot = { totalAssets, totalSupply, highWaterMark, feeBps };
  const price = sharePriceWad(snapshot);
  return VaultReportSchema.parse({
    vault,
    chainId: await client.getChainId(),
    blockNumber: blockNumber.toString(),
    asset: { symbol, address: asset },
    tvlUsdc: formatUsdc(totalAssets),
    totalShares: formatUnits(totalSupply, decimals),
    sharePriceUsdc: wadPriceToUsdc(price, decimals),
    highWaterMarkUsdc: wadPriceToUsdc(highWaterMark, decimals),
    sharePriceAboveHighWaterMark: price > highWaterMark,
    pendingFeeUsdc: formatUsdc(pendingFeeAssets(snapshot)),
    feeBps: Number(feeBps),
    feeRecipient,
    depositCapUsdc: formatUsdc(depositCap),
    capRoomUsdc: formatUsdc(capRoom),
    paused,
    notes: `Live reads at block ${blockNumber.toString()}. Performance fees accrue only while the share price is above the high-water mark.`,
  });
}
