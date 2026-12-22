import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type Stage = "policy" | "simulation" | "approval" | "execution";
export type Outcome = "allowed" | "blocked" | "approved" | "declined" | "confirmed" | "failed";

export interface DecisionRecord {
  stage: Stage;
  outcome: Outcome;
  action: Record<string, string>;
  reason: string;
  rule?: string;
  txHash?: string;
}

/** Append-only audit trail: one JSON line per decision, allowed or blocked, with the reason. */
export class DecisionLog {
  constructor(
    private readonly path: string,
    private readonly now: () => number = Date.now,
  ) {
    mkdirSync(dirname(path), { recursive: true });
  }

  append(record: DecisionRecord): void {
    appendFileSync(this.path, JSON.stringify({ at: new Date(this.now()).toISOString(), ...record }) + "\n");
  }
}
