import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { AddressSchema, UsdcAmount, parseUsdc } from "./units.js";

export const PROJECT_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

const UsdcLimit = UsdcAmount.transform(parseUsdc);

/** The spend policy. It lives in a file the operator controls; nothing the model says can change it. */
export const PolicyConfigSchema = z.strictObject({
  chainId: z.number().int().positive(),
  network: z.templateLiteral(["eip155:", z.number().int().positive()]),
  usdc: AddressSchema,
  vault: AddressSchema,
  allowlist: z.strictObject({
    /** Contracts the agent may call. */
    contracts: z.array(AddressSchema).min(1),
    /** Addresses that may receive a token allowance. */
    spenders: z.array(AddressSchema),
    /** Addresses transfer_usdc may send to. */
    recipients: z.array(AddressSchema),
    /** Addresses an x402 seller may ask to be paid at. */
    payees: z.array(AddressSchema),
  }),
  limits: z.strictObject({
    maxPerTxUsdc: UsdcLimit,
    dailyCapUsdc: UsdcLimit,
    minReserveUsdc: UsdcLimit,
    approvalAboveUsdc: UsdcLimit,
    maxPaymentUsdc: UsdcLimit,
  }),
});

export type PolicyConfig = z.output<typeof PolicyConfigSchema>;

export function loadPolicy(path: string): PolicyConfig {
  const config = PolicyConfigSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  if (`eip155:${config.chainId}` !== config.network) {
    throw new Error(`policy network ${config.network} does not match chainId ${config.chainId}`);
  }
  return config;
}

const SettingsSchema = z.object({
  RPC_URL: z.url().default("https://sepolia.base.org"),
  POLICY_FILE: z.string().default(join(PROJECT_ROOT, "policy.json")),
  AGENT_DATA_DIR: z.string().default(join(PROJECT_ROOT, "data")),
  REPORT_URL: z.url().default("http://localhost:4021/vault-report"),
  AGENT_KEYSTORE: z.string().default(join(homedir(), ".foundry", "keystores", "agent")),
  AGENT_KEYCHAIN_SERVICE: z.string().default("web3-agent-keystore"),
  AGENT_KEYSTORE_PASSWORD: z.string().optional(),
  CLAUDE_BIN: z.string().default("claude"),
  AGENT_MODEL: z.string().default("claude-sonnet-5-6"),
});

export type Settings = z.output<typeof SettingsSchema>;

export function loadSettings(env: NodeJS.ProcessEnv = process.env): Settings {
  return SettingsSchema.parse(env);
}

export const EXPLORER_URL = "https://base-sepolia.blockscout.com";
