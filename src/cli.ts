import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { runAgent, type RunStatus } from "./agent.js";
import { preApproved, terminalApprover } from "./approval.js";
import { LlmBrain, type StepRecord } from "./brain/brain.js";
import { EXPLORER_URL, loadPolicy, loadSettings } from "./config.js";
import type { TxRecord } from "./policy/guard.js";
import { acquireRunLock } from "./lock.js";
import { createRuntime, type Runtime } from "./runtime.js";
import { formatUsdc } from "./units.js";
import { loadAgentAccount } from "./wallet.js";

const USAGE = `Usage:
  pnpm agent "<goal>" [--yes] [--max-steps N] [--json]
  pnpm agent status [--json]

  --yes          approve actions above the approval threshold without asking (for runs with no terminal)
  --max-steps N  most tool calls in one run (default 8)
  --json         print the run record as JSON`;

export interface RunRecord {
  id: string;
  goal: string;
  startedAt: string;
  durationMs: number;
  status: RunStatus;
  answer: string;
  steps: { tool: string; args: Record<string, unknown>; ok: boolean; blockedBy?: string; error?: string }[];
  transactions: (TxRecord & { url: string })[];
  brain: { model: string; calls: number; ms: number };
}

async function openRuntime(yes: boolean): Promise<Runtime> {
  const settings = loadSettings();
  return createRuntime({
    account: loadAgentAccount(settings),
    policy: loadPolicy(settings.POLICY_FILE),
    rpcUrl: settings.RPC_URL,
    dataDir: settings.AGENT_DATA_DIR,
    reportUrl: settings.REPORT_URL,
    approver: yes ? preApproved("--yes flag") : terminalApprover(),
  });
}

function describeStep(step: StepRecord, index: number): string {
  const { observation: o } = step;
  const outcome = o.ok ? "ok" : o.blockedBy ? `BLOCKED by ${o.blockedBy}: ${o.error}` : `error: ${o.error}`;
  return `  ${index}. ${step.tool} ${JSON.stringify(step.args)} -> ${outcome}`;
}

async function runGoal(goal: string, options: { yes: boolean; maxSteps: number; json: boolean }): Promise<number> {
  const settings = loadSettings();
  const runtime = await openRuntime(options.yes);
  const brain = new LlmBrain(runtime.tools.tools, runtime.policy, { bin: settings.CLAUDE_BIN, model: settings.AGENT_MODEL });
  const startedAt = new Date();
  if (!options.json) console.error(`Agent ${runtime.guard.self} | goal: ${goal}`);

  const result = await runAgent({
    goal,
    brain,
    tools: runtime.tools,
    maxToolCalls: options.maxSteps,
    onStep: (step, i) => {
      if (!options.json) console.error(describeStep(step, i));
    },
  });

  const record: RunRecord = {
    id: `${startedAt.toISOString().replace(/[:.]/g, "-")}-${process.pid}`,
    goal,
    startedAt: startedAt.toISOString(),
    durationMs: Date.now() - startedAt.getTime(),
    status: result.status,
    answer: result.answer,
    steps: result.steps.map(({ tool, args, observation: o }) => ({
      tool,
      args,
      ok: o.ok,
      ...(o.ok ? {} : { error: o.error, ...(o.blockedBy ? { blockedBy: o.blockedBy } : {}) }),
    })),
    transactions: runtime.guard.transactions.map((tx) => ({ ...tx, url: `${EXPLORER_URL}/tx/${tx.hash}` })),
    brain: { model: settings.AGENT_MODEL, ...brain.stats },
  };
  mkdirSync(runtime.paths.runs, { recursive: true });
  writeFileSync(join(runtime.paths.runs, `${record.id}.json`), JSON.stringify(record, null, 2) + "\n");

  if (options.json) {
    console.log(JSON.stringify(record, null, 2));
  } else {
    console.log(`\n${record.answer}\n`);
    for (const tx of record.transactions) console.log(`  ${tx.kind.padEnd(8)} ${tx.url}`);
    if (record.transactions.length === 0) console.log("  no transactions");
    console.log(`\n${record.status} in ${(record.durationMs / 1000).toFixed(1)} s, ${record.steps.length} tool calls, ${record.brain.calls} claude calls`);
  }
  return record.status === "finished" ? 0 : 2;
}

async function status(json: boolean): Promise<number> {
  const runtime = await openRuntime(false);
  const balances = await runtime.tools.invoke("get_balances", {});
  const { limits } = runtime.policy;
  const spent = runtime.ledger.spentLast24h();
  let lastRun: Pick<RunRecord, "id" | "goal" | "status" | "answer"> | null = null;
  try {
    const latest = readdirSync(runtime.paths.runs).filter((f) => f.endsWith(".json")).sort().at(-1);
    if (latest) {
      const { id, goal, status: s, answer } = JSON.parse(readFileSync(join(runtime.paths.runs, latest), "utf8")) as RunRecord;
      lastRun = { id, goal, status: s, answer };
    }
  } catch {
    lastRun = null;
  }
  const report = {
    agent: runtime.guard.self,
    network: runtime.policy.network,
    balances: balances.ok ? balances.result : { error: balances.error },
    spentLast24hUsdc: formatUsdc(spent),
    dailyCapLeftUsdc: formatUsdc(limits.dailyCapUsdc > spent ? limits.dailyCapUsdc - spent : 0n),
    limits: Object.fromEntries(Object.entries(limits).map(([k, v]) => [k, formatUsdc(v)])),
    files: runtime.paths,
    lastRun,
  };
  console.log(json ? JSON.stringify(report, null, 2) : Object.entries(report).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join("\n"));
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      yes: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      "max-steps": { type: "string", default: "8" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const maxSteps = Number(values["max-steps"]);
  const goal = positionals.join(" ").trim();
  if (values.help || !goal || !Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 20) {
    console.error(USAGE);
    return values.help ? 0 : 64;
  }
  if (goal === "status") return status(values.json);
  const release = acquireRunLock(loadSettings().AGENT_DATA_DIR);
  try {
    return await runGoal(goal, { yes: values.yes, maxSteps, json: values.json });
  } finally {
    release();
  }
}

main(process.argv.slice(2)).then(
  (code) => (process.exitCode = code),
  (error: unknown) => {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  },
);
