import { join } from "node:path";
import { serve } from "@hono/node-server";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { z } from "zod";
import { assertChainId, createReader } from "./chain.js";
import { PROJECT_ROOT, loadPolicy } from "./config.js";
import { AddressSchema } from "./units.js";
import { createSellerApp } from "./x402/seller.js";
import { readVaultReport } from "./x402/report.js";

const SellerEnv = z.object({
  PORT: z.coerce.number().int().positive().default(4021),
  RPC_URL: z.url().default("https://sepolia.base.org"),
  POLICY_FILE: z.string().default(join(PROJECT_ROOT, "policy.json")),
  FACILITATOR_URL: z.url().default("https://x402.org/facilitator"),
  /** Where report revenue goes: the deployer address by default. */
  SELLER_PAY_TO: AddressSchema.default("0x8dC1e48534C193Ead11976B95C3f08984eB6D010"),
  REPORT_PRICE: z.string().regex(/^\$\d+(\.\d+)?$/).default("$0.01"),
});

const env = SellerEnv.parse(process.env);
const policy = loadPolicy(env.POLICY_FILE);
const reader = createReader(env.RPC_URL);
await assertChainId(reader, policy.chainId);

const app = createSellerApp({
  payTo: env.SELLER_PAY_TO,
  price: env.REPORT_PRICE,
  network: policy.network,
  facilitator: new HTTPFacilitatorClient({ url: env.FACILITATOR_URL }),
  report: () => readVaultReport(reader, policy.vault),
});

serve({ fetch: app.fetch, port: env.PORT }, ({ port }) => {
  console.log(`vault-report seller on http://localhost:${port}/vault-report (${env.REPORT_PRICE} USDC to ${env.SELLER_PAY_TO}, facilitator ${env.FACILITATOR_URL})`);
});
