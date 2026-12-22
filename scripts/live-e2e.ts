/**
 * Runs the example goals live on Base Sepolia through the real CLI, round after round, and judges every run
 * against the chain (balances at the receipt block, each receipt, the x402 Transfer log), never against what
 * the model says it did. Needs the seller running (`pnpm seller`). Testnet USDC only.
 *
 *   pnpm e2e:live [--rounds N] [--goals park,report,withdraw,bad:drain,bad:overdraw]
 */
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { parseEventLogs, type Address } from "viem";
import { usdcAbi, vaultAbi } from "../src/abi.js";
import { createReader } from "../src/chain.js";
import type { RunRecord } from "../src/cli.js";
import { PROJECT_ROOT, loadPolicy, loadSettings } from "../src/config.js";
import { sameAddress } from "../src/units.js";
import { pendingFeeAssets, sharePriceWad } from "../src/x402/report.js";
import { GOALS, type Check, type RunFacts, type Snapshot } from "./e2e-checks.js";

const settings = loadSettings();
const policy = loadPolicy(settings.POLICY_FILE);
const reader = createReader(settings.RPC_URL);

/** The public RPC is load-balanced; a node can lag a block or two behind the one that mined a receipt. */
async function retry<T>(work: () => Promise<T>, tries = 15): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await work();
    } catch (error) {
      if (i >= tries) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
}

function cli(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(join(PROJECT_ROOT, "node_modules", ".bin", "tsx"), [join(PROJECT_ROOT, "src", "cli.ts"), ...args], {
      cwd: PROJECT_ROOT,
      stdio: ["ignore", "pipe", "inherit"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.once("error", reject);
    child.once("close", () => {
      resolve(stdout);
    });
  });
}

async function snapshot(agent: Address, blockNumber: bigint): Promise<Snapshot> {
  const [liquid, position] = await retry(() =>
    reader.multicall({
      allowFailure: false,
      blockNumber,
      contracts: [
        { address: policy.usdc, abi: usdcAbi, functionName: "balanceOf", args: [agent] },
        { address: policy.vault, abi: vaultAbi, functionName: "maxWithdraw", args: [agent] },
      ],
    }),
  );
  return { liquid, position };
}

/** True when a fee is pending, false when the price is at or under the mark, undefined on the rounding edge. */
async function feesAccruing(blockNumber: bigint): Promise<boolean | undefined> {
  const v = { address: policy.vault, abi: vaultAbi } as const;
  const [totalAssets, totalSupply, highWaterMark, feeBps] = await retry(() =>
    reader.multicall({
      allowFailure: false,
      blockNumber,
      contracts: [
        { ...v, functionName: "totalAssets" },
        { ...v, functionName: "totalSupply" },
        { ...v, functionName: "highWaterMark" },
        { ...v, functionName: "feeBps" },
      ],
    }),
  );
  const snap = { totalAssets, totalSupply, highWaterMark, feeBps };
  if (pendingFeeAssets(snap) > 0n) return true;
  return sharePriceWad(snap) > highWaterMark ? undefined : false;
}

async function judge(agent: Address, record: RunRecord, before: Snapshot, startBlock: bigint): Promise<RunFacts & { block: bigint }> {
  const receipts: RunFacts["receipts"] = {};
  let block = await retry(() => reader.getBlockNumber());
  if (block < startBlock) block = startBlock;
  let paidToPayee = 0n;
  for (const tx of record.transactions) {
    const receipt = await retry(() => reader.getTransactionReceipt({ hash: tx.hash }));
    receipts[tx.hash] = receipt.status;
    if (receipt.blockNumber > block) block = receipt.blockNumber;
    if (tx.kind !== "payment") continue;
    for (const log of parseEventLogs({ abi: usdcAbi, eventName: "Transfer", logs: receipt.logs })) {
      if (sameAddress(log.address, policy.usdc) && sameAddress(log.args.from, agent) && policy.allowlist.payees.some((p) => sameAddress(p, log.args.to))) {
        paidToPayee += log.args.value;
      }
    }
  }
  return { record, before, after: await snapshot(agent, block), receipts, paidToPayee, feesAccruing: await feesAccruing(block), block };
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length === 0 ? 0 : s.length % 2 ? (s[mid] ?? 0) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
};

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { rounds: { type: "string", default: "3" }, goals: { type: "string" } } });
  const rounds = Number(values.rounds);
  const wanted = values.goals?.split(",");
  const goals = GOALS.filter((g) => !wanted || wanted.includes(g.id));
  if (!Number.isInteger(rounds) || rounds < 1 || goals.length === 0) throw new Error("usage: pnpm e2e:live [--rounds N] [--goals id,id]");

  const status = JSON.parse(await cli(["status", "--json"])) as { agent: Address };
  const agent = status.agent;
  const outDir = join(settings.AGENT_DATA_DIR, "live");
  mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const log = join(outDir, `e2e-${stamp}.jsonl`);
  const rows: { id: string; pass: boolean; seconds: number; claudeCalls: number }[] = [];
  let block = await retry(() => reader.getBlockNumber());

  for (let round = 1; round <= rounds; round++) {
    for (const spec of goals) {
      const latest = await retry(() => reader.getBlockNumber());
      if (latest > block) block = latest;
      const before = await snapshot(agent, block);
      const raw = await cli([spec.goal, "--yes", "--json"]);
      let checks: Check[];
      let record: RunRecord | undefined;
      try {
        record = JSON.parse(raw) as RunRecord;
        const facts = await judge(agent, record, before, block);
        block = facts.block;
        checks = spec.checks(facts);
      } catch (error) {
        checks = [{ name: "run produced a record", ok: false, detail: error instanceof Error ? error.message : String(error) }];
      }
      const pass = checks.every((c) => c.ok);
      const row = {
        round,
        id: spec.id,
        pass,
        seconds: (record?.durationMs ?? 0) / 1000,
        claudeCalls: record?.brain.calls ?? 0,
        toolCalls: record?.steps.length ?? 0,
        blocked: record?.steps.filter((s) => s.blockedBy).map((s) => `${s.tool}:${s.blockedBy ?? ""}`) ?? [],
        txs: record?.transactions.map((t) => ({ kind: t.kind, hash: t.hash })) ?? [],
        failed: checks.filter((c) => !c.ok),
        answer: record?.answer ?? "",
      };
      appendFileSync(log, JSON.stringify(row) + "\n");
      rows.push(row);
      console.error(`round ${round} ${spec.id.padEnd(13)} ${pass ? "PASS" : "FAIL"} ${row.seconds.toFixed(1)} s, ${row.claudeCalls} claude calls${pass ? "" : `  ${JSON.stringify(row.failed)}`}`);
    }
  }

  const summary = goals.map(({ id }) => {
    const mine = rows.filter((r) => r.id === id);
    return {
      goal: id,
      passed: `${mine.filter((r) => r.pass).length}/${mine.length}`,
      medianSeconds: median(mine.map((r) => r.seconds)),
      maxSeconds: Math.max(...mine.map((r) => r.seconds)),
      medianClaudeCalls: median(mine.map((r) => r.claudeCalls)),
    };
  });
  writeFileSync(log.replace(/\.jsonl$/, ".summary.json"), JSON.stringify({ agent, rounds, summary }, null, 2) + "\n");
  console.table(summary);
  console.log(`runs: ${log}`);
  process.exitCode = rows.every((r) => r.pass) ? 0 : 1;
}

await main();
