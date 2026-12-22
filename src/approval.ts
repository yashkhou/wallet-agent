import { createInterface } from "node:readline/promises";
import type { Approver } from "./policy/guard.js";

/** `--yes`: the operator approved up front, for runs with nobody at the terminal. */
export const preApproved =
  (via: string): Approver =>
  () =>
    Promise.resolve({ approved: true, via });

/** Asks at the terminal. With no terminal and no `--yes`, the answer is no. */
export function terminalApprover(input: NodeJS.ReadStream = process.stdin, output: NodeJS.WriteStream = process.stderr): Approver {
  return async ({ summary }) => {
    if (!input.isTTY) return { approved: false, via: "no terminal to ask and --yes was not given" };
    const rl = createInterface({ input, output });
    try {
      const answer = await rl.question(`\nApprove: ${summary}? [y/N] `);
      const approved = /^y(es)?$/i.test(answer.trim());
      return { approved, via: approved ? "approved at the terminal" : "declined at the terminal" };
    } finally {
      rl.close();
    }
  };
}
