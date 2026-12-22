import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"; // exists, owned by someone else
  }
}

/**
 * One agent run per data directory. The spend ledger checks the 24h cap and then records the spend, and the
 * wallet's nonces are fetched per transaction; both assume a single writer, so a second run must wait its turn.
 * A lock left by a crashed run (its pid is gone) is taken over. Returns the release function.
 */
export function acquireRunLock(dataDir: string): () => void {
  mkdirSync(dataDir, { recursive: true });
  const path = join(dataDir, "agent.lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, String(process.pid), { flag: "wx" });
      return () => {
        rmSync(path, { force: true });
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const holder = Number(readFileSync(path, "utf8"));
      if (isAlive(holder)) throw new Error(`another agent run (pid ${holder}) is using ${dataDir}; try again when it finishes`, { cause: error });
      rmSync(path, { force: true });
    }
  }
  throw new Error(`could not take the run lock in ${dataDir}`);
}
