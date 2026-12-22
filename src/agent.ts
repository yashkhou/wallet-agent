import type { Brain, StepRecord } from "./brain/brain.js";
import type { ToolRegistry } from "./tools.js";

export type RunStatus = "finished" | "out_of_steps" | "brain_error";

export interface RunResult {
  status: RunStatus;
  answer: string;
  steps: StepRecord[];
}

export interface RunOptions {
  goal: string;
  brain: Brain;
  tools: ToolRegistry;
  /** Most tool calls in one run; the brain gets one more turn after the last to give its answer. */
  maxToolCalls: number;
  onStep?: (step: StepRecord, index: number) => void;
}

/**
 * Plan, act, observe. The brain only ever proposes; tools validate arguments, and every action that moves
 * funds goes through the Guard. A failed or blocked tool call becomes an observation the brain can read.
 */
export async function runAgent({ goal, brain, tools, maxToolCalls, onStep }: RunOptions): Promise<RunResult> {
  const steps: StepRecord[] = [];
  for (;;) {
    const toolCallsLeft = maxToolCalls - steps.length;
    let decision;
    try {
      // A snapshot, so a brain that keeps its input (as the scripted one does) sees the history as it was.
      decision = await brain.decide({ goal, steps: [...steps], toolCallsLeft });
    } catch (error) {
      // No fallback guess: with no plan the safe move is to stop and say why.
      return { status: "brain_error", answer: `Stopped: ${error instanceof Error ? error.message : String(error)}`, steps };
    }
    if (decision.action === "finish") return { status: "finished", answer: decision.answer, steps };
    if (toolCallsLeft <= 0) {
      return { status: "out_of_steps", answer: `Stopped after ${maxToolCalls} tool calls without a final answer.`, steps };
    }
    const step: StepRecord = {
      thought: decision.thought,
      tool: decision.tool,
      args: decision.args,
      observation: await tools.invoke(decision.tool, decision.args),
    };
    steps.push(step);
    onStep?.(step, steps.length);
  }
}
