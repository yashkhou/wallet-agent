import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { acquireRunLock } from "../../src/lock.js";

const fresh = () => mkdtempSync(join(tmpdir(), "lock-"));

describe("acquireRunLock", () => {
  it("lets one run in at a time and frees the directory on release", () => {
    const dir = fresh();
    const release = acquireRunLock(dir);
    expect(() => acquireRunLock(dir)).toThrow(/another agent run \(pid \d+\)/);
    release();
    expect(existsSync(join(dir, "agent.lock"))).toBe(false);
    acquireRunLock(dir)();
  });

  it("takes over a lock left by a run that crashed", () => {
    const dir = fresh();
    writeFileSync(join(dir, "agent.lock"), "2147483646"); // no such process
    const release = acquireRunLock(dir);
    expect(() => acquireRunLock(dir)).toThrow(/another agent run/);
    release();
  });

  it("treats an unreadable lock as stale", () => {
    const dir = fresh();
    writeFileSync(join(dir, "agent.lock"), "garbage");
    expect(() => {
      acquireRunLock(dir)();
    }).not.toThrow();
  });
});
