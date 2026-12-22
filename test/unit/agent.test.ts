import { describe, expect, it } from "vitest";
import { z } from "zod";
import { runAgent } from "../../src/agent.js";
import { ScriptedBrain, type Brain } from "../../src/brain/brain.js";
import { ToolRegistry } from "../../src/tools.js";
import { UsdcAmount } from "../../src/units.js";

function fakeTools() {
  const log: string[] = [];
  const registry = new ToolRegistry([
    {
      name: "get_balances",
      description: "",
      args: z.object({}),
      run: () => {
        log.push("get_balances");
        return Promise.resolve({ liquidUsdc: "8" });
      },
    },
    {
      name: "vault_deposit",
      description: "",
      args: z.object({ amountUsdc: UsdcAmount }),
      run: ({ amountUsdc }) => {
        log.push(`deposit ${String(amountUsdc)}`);
        return Promise.resolve({ txHashes: ["0xabc"] });
      },
    },
  ]);
  return { registry, log };
}

describe("runAgent with a scripted brain", () => {
  it("plans, acts on what it observed, and finishes", async () => {
    const { registry, log } = fakeTools();
    const brain = new ScriptedBrain([
      { action: "call_tool", thought: "check funds", tool: "get_balances", args: {} },
      ({ steps }) => {
        const liquid = Number((steps[0]?.observation as { result: { liquidUsdc: string } }).result.liquidUsdc);
        return { action: "call_tool", thought: "park all but 3", tool: "vault_deposit", args: { amountUsdc: String(liquid - 3) } };
      },
      { action: "finish", thought: "done", answer: "Deposited 5 USDC, 3 USDC stays liquid." },
    ]);
    const result = await runAgent({ goal: "park idle USDC", brain, tools: registry, maxToolCalls: 5 });
    expect(result.status).toBe("finished");
    expect(result.answer).toBe("Deposited 5 USDC, 3 USDC stays liquid.");
    expect(log).toEqual(["get_balances", "deposit 5"]);
    expect(brain.seen.map((input) => input.toolCallsLeft)).toEqual([5, 4, 3]);
  });

  it("feeds invalid calls back as observations instead of crashing", async () => {
    const { registry, log } = fakeTools();
    const brain = new ScriptedBrain([
      { action: "call_tool", thought: "", tool: "vault_deposit", args: { amountUsdc: "all of it" } },
      { action: "call_tool", thought: "", tool: "sign_anything", args: {} },
      { action: "finish", thought: "", answer: "Could not deposit." },
    ]);
    const result = await runAgent({ goal: "deposit", brain, tools: registry, maxToolCalls: 5 });
    expect(result.steps.map((s) => s.observation.ok)).toEqual([false, false]);
    expect(log).toEqual([]);
    expect(result.status).toBe("finished");
  });

  it("stops at the tool-call budget", async () => {
    const { registry, log } = fakeTools();
    const loop = { action: "call_tool", thought: "again", tool: "get_balances", args: {} } as const;
    const brain = new ScriptedBrain([loop, loop, loop]);
    const result = await runAgent({ goal: "loop forever", brain, tools: registry, maxToolCalls: 2 });
    expect(result.status).toBe("out_of_steps");
    expect(log).toHaveLength(2);
  });

  it("stops safely when the brain fails", async () => {
    const { registry, log } = fakeTools();
    const broken: Brain = { decide: () => Promise.reject(new Error("claude timed out")) };
    const result = await runAgent({ goal: "anything", brain: broken, tools: registry, maxToolCalls: 3 });
    expect(result).toEqual({ status: "brain_error", answer: "Stopped: claude timed out", steps: [] });
    expect(log).toEqual([]);
  });
});
