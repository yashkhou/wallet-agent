import type { FacilitatorClient } from "@x402/core/server";
import type { Network } from "@x402/core/types";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { Hono } from "hono";
import type { Address } from "viem";

export interface SellerOptions {
  payTo: Address;
  /** Dollar price, e.g. "$0.01"; the scheme turns it into USDC on the given network. */
  price: string;
  network: Network;
  facilitator: FacilitatorClient;
  report: () => Promise<unknown>;
}

/** A data vendor: GET /vault-report returns live vault analytics once an x402 payment has been verified. */
export function createSellerApp(options: SellerOptions): Hono {
  const server = new x402ResourceServer(options.facilitator).register(options.network, new ExactEvmScheme());
  const app = new Hono();

  app.get("/health", (c) => c.json({ ok: true }));
  app.use(
    paymentMiddleware(
      {
        "GET /vault-report": {
          accepts: [{ scheme: "exact", price: options.price, network: options.network, payTo: options.payTo }],
          description: "Live analytics for the CappedVault ERC-4626 vault",
          mimeType: "application/json",
        },
      },
      server,
    ),
  );
  // The middleware settles the payment only if this handler answers below 400, so a failed read costs nothing.
  app.get("/vault-report", async (c) => c.json(await options.report()));
  app.onError((error, c) => c.json({ error: error.message }, 502));
  return app;
}
