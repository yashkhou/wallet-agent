import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PROJECT_ROOT, PolicyConfigSchema, type PolicyConfig } from "../../src/config.js";
import { parseUsdc } from "../../src/units.js";

export const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
export const VAULT = "0x448e1ADc266FfFD257742d19e592cA0A4A4c585b";
export const DEPLOYER = "0x8dC1e48534C193Ead11976B95C3f08984eB6D010";
export const DEAD = "0x000000000000000000000000000000000000dEaD";

/** The repo's policy.json as written on disk. */
export function rawPolicy(): Record<string, unknown> & { limits: Record<string, string> } {
  return JSON.parse(readFileSync(join(PROJECT_ROOT, "policy.json"), "utf8")) as Record<string, unknown> & { limits: Record<string, string> };
}

/** The repo's policy.json with some limits overridden. */
export function testPolicy(limits: Partial<Record<keyof PolicyConfig["limits"], string>> = {}): PolicyConfig {
  const raw = rawPolicy();
  return PolicyConfigSchema.parse({ ...raw, limits: { ...raw.limits, ...limits } });
}

export const usdc = parseUsdc;
