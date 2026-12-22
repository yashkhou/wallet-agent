import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

export const DAY_MS = 24 * 60 * 60 * 1000;

const SpendSchema = z.strictObject({
  id: z.string(),
  at: z.number().int(),
  kind: z.string(),
  amount: z.string().regex(/^\d+$/),
  status: z.enum(["pending", "confirmed", "failed"]),
  txHash: z.string().optional(),
});

const StateSchema = z.strictObject({ version: z.literal(1), spends: z.array(SpendSchema) });

type Spend = z.infer<typeof SpendSchema>;
type State = z.infer<typeof StateSchema>;

/**
 * The rolling 24h spend ledger, kept in state.json.
 *
 * A spend is written as `pending` before the transaction is broadcast and only released if it fails,
 * so a crash mid-send can over-count the cap but never under-count it. A corrupt file stops the agent
 * instead of being reset, because resetting would silently lift the cap.
 */
export class SpendLedger {
  constructor(
    private readonly path: string,
    private readonly now: () => number = Date.now,
  ) {}

  spentLast24h(): bigint {
    const since = this.now() - DAY_MS;
    return this.read()
      .spends.filter((s) => s.status !== "failed" && s.at > since)
      .reduce((sum, s) => sum + BigInt(s.amount), 0n);
  }

  reserve(kind: string, amount: bigint): string {
    const id = randomUUID();
    this.update((state) => state.spends.push({ id, at: this.now(), kind, amount: amount.toString(), status: "pending" }));
    return id;
  }

  confirm(id: string, txHash: string): void {
    this.patch(id, { status: "confirmed", txHash });
  }

  release(id: string): void {
    this.patch(id, { status: "failed" });
  }

  private patch(id: string, change: Partial<Spend>): void {
    this.update((state) => {
      const spend = state.spends.find((s) => s.id === id);
      if (!spend) throw new Error(`unknown spend ${id}`);
      Object.assign(spend, change);
    });
  }

  private read(): State {
    if (!existsSync(this.path)) return { version: 1, spends: [] };
    const parsed = StateSchema.safeParse(JSON.parse(readFileSync(this.path, "utf8")));
    if (!parsed.success) throw new Error(`state file ${this.path} is corrupt; refusing to guess the spend cap`);
    return parsed.data;
  }

  private update(mutate: (state: State) => void): void {
    const state = this.read();
    mutate(state);
    // Entries older than the window can no longer affect a decision; decisions.jsonl keeps the history.
    const keepAfter = this.now() - 2 * DAY_MS;
    state.spends = state.spends.filter((s) => s.at > keepAfter);
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${String(process.pid)}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
    renameSync(tmp, this.path); // atomic on POSIX: readers see the old file or the new one, never half
  }
}
