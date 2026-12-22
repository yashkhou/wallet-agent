import { execFileSync } from "node:child_process";
import { createDecipheriv, scryptSync, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { bytesToHex, concat, hexToBytes, keccak256, nonceManager, type Hex, type PrivateKeyAccount } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";
import type { Settings } from "./config.js";

const HexBytes = z.string().regex(/^(0x)?[0-9a-fA-F]+$/).transform((s): Hex => (s.startsWith("0x") ? (s as Hex) : `0x${s}`));

/** Web3 Secret Storage v3 with scrypt, the format `cast wallet new` and `cast wallet import` write. */
const KeystoreSchema = z.object({
  crypto: z.object({
    cipher: z.literal("aes-128-ctr"),
    ciphertext: HexBytes,
    cipherparams: z.object({ iv: HexBytes }),
    kdf: z.literal("scrypt"),
    kdfparams: z.object({
      dklen: z.literal(32),
      n: z.number().int().positive(),
      r: z.number().int().positive(),
      p: z.number().int().positive(),
      salt: HexBytes,
    }),
    mac: HexBytes,
  }),
});

/** Decrypts a keystore in memory. The key is returned to the caller only; nothing is logged or written. */
export function decryptKeystore(json: string, password: string): Hex {
  const { crypto } = KeystoreSchema.parse(JSON.parse(json));
  const { n, r, p, dklen, salt } = crypto.kdfparams;
  const derived = scryptSync(password, hexToBytes(salt), dklen, { N: n, r, p, maxmem: 256 * n * r });
  const ciphertext = hexToBytes(crypto.ciphertext);

  const mac = hexToBytes(keccak256(concat([derived.subarray(16, 32), ciphertext])));
  const expected = hexToBytes(crypto.mac);
  if (mac.length !== expected.length || !timingSafeEqual(mac, expected)) throw new Error("wrong keystore password");

  const decipher = createDecipheriv("aes-128-ctr", derived.subarray(0, 16), hexToBytes(crypto.cipherparams.iv));
  return bytesToHex(Buffer.concat([decipher.update(ciphertext), decipher.final()]));
}

function keychainPassword(service: string): string {
  try {
    return execFileSync("security", ["find-generic-password", "-s", service, "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    throw new Error(`no keystore password: set AGENT_KEYSTORE_PASSWORD or add Keychain item "${service}"`);
  }
}

/** Loads the agent's account. The password comes from the environment or the macOS Keychain. */
export function loadAgentAccount(settings: Pick<Settings, "AGENT_KEYSTORE" | "AGENT_KEYCHAIN_SERVICE" | "AGENT_KEYSTORE_PASSWORD">): PrivateKeyAccount {
  const password = settings.AGENT_KEYSTORE_PASSWORD ?? keychainPassword(settings.AGENT_KEYCHAIN_SERVICE);
  const key = decryptKeystore(readFileSync(settings.AGENT_KEYSTORE, "utf8"), password);
  // The nonce manager hands out nonces locally, so back-to-back sends don't trip over a lagging RPC node.
  return privateKeyToAccount(key, { nonceManager });
}
