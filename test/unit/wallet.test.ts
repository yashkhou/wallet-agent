import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PROJECT_ROOT } from "../../src/config.js";
import { decryptKeystore, loadAgentAccount } from "../../src/wallet.js";

// Made with `cast wallet import` from anvil's public test account #1, so it is safe to commit.
const FIXTURE = join(PROJECT_ROOT, "test", "fixtures", "anvil-account-1.keystore.json");
const ADDRESS = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

describe("Foundry keystore", () => {
  it("decrypts a keystore written by cast", () => {
    const account = loadAgentAccount({ AGENT_KEYSTORE: FIXTURE, AGENT_KEYCHAIN_SERVICE: "unused", AGENT_KEYSTORE_PASSWORD: "fixture-password" });
    expect(account.address).toBe(ADDRESS);
  });

  it("rejects a wrong password before decrypting", () => {
    expect(() => decryptKeystore(readFileSync(FIXTURE, "utf8"), "wrong")).toThrow("wrong keystore password");
  });

  it("never puts the key in the account's printable form", () => {
    const account = loadAgentAccount({ AGENT_KEYSTORE: FIXTURE, AGENT_KEYCHAIN_SERVICE: "unused", AGENT_KEYSTORE_PASSWORD: "fixture-password" });
    const key = decryptKeystore(readFileSync(FIXTURE, "utf8"), "fixture-password").slice(2);
    expect(JSON.stringify(account)).not.toContain(key);
  });
});
