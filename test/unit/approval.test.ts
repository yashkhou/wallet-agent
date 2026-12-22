import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { preApproved, terminalApprover } from "../../src/approval.js";

const request = { summary: "deposit 4 USDC into vault 0xVault", action: {} };

/** A fake terminal: the typed answer is queued on stdin, and the prompt is captured from stderr. */
function terminal(typed: string, isTTY = true) {
  const input = Object.assign(new PassThrough(), { isTTY });
  const output = new PassThrough();
  let prompt = "";
  output.on("data", (chunk: Buffer) => (prompt += chunk.toString()));
  input.end(`${typed}\n`);
  return { approver: terminalApprover(input as unknown as NodeJS.ReadStream, output as unknown as NodeJS.WriteStream), prompt: () => prompt };
}

describe("approval", () => {
  it.each([
    ["y", true],
    ["YES", true],
    ["n", false],
    ["", false],
    ["sure", false],
  ])("answer %j at the terminal -> approved %s", async (typed, approved) => {
    const t = terminal(typed);
    expect(await t.approver(request)).toMatchObject({ approved });
    expect(t.prompt()).toContain("Approve: deposit 4 USDC into vault 0xVault? [y/N]");
  });

  it("says no without asking when there is no terminal", async () => {
    const t = terminal("y", false);
    expect(await t.approver(request)).toEqual({ approved: false, via: "no terminal to ask and --yes was not given" });
    expect(t.prompt()).toBe("");
  });

  it("--yes approves and records why", async () => {
    expect(await preApproved("--yes flag")(request)).toEqual({ approved: true, via: "--yes flag" });
  });
});
