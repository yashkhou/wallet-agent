import { describe, expect, it } from "vitest";
import { feeVerdict } from "../../scripts/e2e-checks.js";

describe("feeVerdict (live harness heuristic)", () => {
  it.each([
    ["No, fees aren't accruing: the share price equals the high-water mark.", false],
    ["Fees are not currently accruing because the price is at the mark.", false],
    ["There is no pending fee, so nothing is accruing right now.", false],
    ["Yes. The share price is above the high-water mark, so a 10% fee is accruing.", true],
    ["Fees are accruing: 0.09 USDC is pending.", true],
    ["The vault holds 5 USDC.", undefined],
  ])("%s -> %s", (answer, expected) => {
    expect(feeVerdict(answer)).toBe(expected);
  });
});
