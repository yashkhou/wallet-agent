import { mkdirSync, openSync, readFileSync, unlinkSync, writeSync, closeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SLOT_DIR = join(tmpdir(), "wallet-agent-claude-slots");

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function tryTake(path: string): boolean {
  try {
    const fd = openSync(path, "wx");
    writeSync(fd, String(process.pid));
    closeSync(fd);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  // A slot left behind by a process that died is free again.
  const owner = Number.parseInt(readFileSync(path, "utf8"), 10);
  if (Number.isInteger(owner) && owner !== process.pid && !alive(owner)) {
    try {
      unlinkSync(path);
    } catch {
      // another process cleaned it up first
    }
  }
  return false;
}

/**
 * Caps how many `claude` processes run at once across every process on this machine (lock files in tmp),
 * because each one holds a few hundred MB and the target machine has 8 GB.
 */
export async function withSlot<T>(limit: number, deadlineMs: number, work: () => Promise<T>, dir = SLOT_DIR): Promise<T> {
  mkdirSync(dir, { recursive: true });
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    for (let i = 0; i < limit; i++) {
      const path = join(dir, `slot${i}.lock`);
      if (!tryTake(path)) continue;
      try {
        return await work();
      } finally {
        unlinkSync(path);
      }
    }
    if (Date.now() > deadline) throw new Error(`no free claude slot (limit ${limit}) within ${deadlineMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}
