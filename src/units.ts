import { formatUnits, getAddress, isAddress, parseUnits, type Address } from "viem";
import { z } from "zod";

export const USDC_DECIMALS = 6;

const DECIMAL_USDC = /^(0|[1-9]\d*)(\.\d{1,6})?$/;

/** A human USDC amount such as "2.5": no sign, no exponent, at most 6 decimals. */
export const UsdcAmount = z
  .string()
  .trim()
  .regex(DECIMAL_USDC, 'must be a decimal USDC amount with at most 6 decimals, e.g. "2.5"');

export const AddressSchema = z
  .string()
  .trim()
  .refine((value) => isAddress(value, { strict: false }), "must be a 0x-prefixed 20-byte address")
  .transform((value): Address => getAddress(value));

export function parseUsdc(amount: string): bigint {
  return parseUnits(UsdcAmount.parse(amount), USDC_DECIMALS);
}

export function formatUsdc(amount: bigint): string {
  return formatUnits(amount, USDC_DECIMALS);
}

export function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
