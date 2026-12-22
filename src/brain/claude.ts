import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withSlot } from "./slots.js";

export class ClaudeError extends Error {
  constructor(
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "ClaudeError";
  }
}

export interface ClaudeOptions {
  bin: string;
  model: string;
  timeoutMs?: number;
  retries?: number;
  /** Most `claude` processes allowed at once on this machine. */
  concurrency?: number;
}

export interface ClaudeResult {
  structured: unknown;
  text: string;
  durationMs: number;
  usage: Record<string, unknown>;
}

/** Credentials that would bill an API account. The child must use the CLI's own Claude Code login instead. */
const BILLING_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"];
const RETRYABLE = /rate.?limit|overloaded|\b(429|502|503|529)\b|timed? ?out|temporar|ECONNRESET|try again/i;

/** The parent's environment minus billing credentials and the variables that mark a nested Claude Code session. */
export function childEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (BILLING_ENV.includes(key)) continue;
    if ((key.startsWith("CLAUDE") || key.startsWith("MCP_")) && key !== "CLAUDE_CONFIG_DIR") continue;
    clean[key] = value;
  }
  clean.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
  return clean;
}

/** Reads the stream-json events `claude -p` prints and returns the final result, refusing API-key billing. */
export function parseStream(stdout: string): { structured: unknown; text: string; usage: Record<string, unknown> } {
  let result: Record<string, unknown> | undefined;
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (event.type === "system" && event.subtype === "init") {
      const source = event.apiKeySource;
      if (source !== undefined && source !== "none") throw new ClaudeError(`refusing: claude reported apiKeySource=${JSON.stringify(source)}`);
    }
    if (event.type === "result") result = event;
  }
  if (!result) throw new ClaudeError("claude printed no result event", true);
  const text = typeof result.result === "string" ? result.result : "";
  if (result.is_error === true) throw new ClaudeError(`claude error: ${(text || String(result.subtype)).slice(0, 300)}`, RETRYABLE.test(text));
  let structured = result.structured_output;
  if (structured === undefined) {
    try {
      structured = JSON.parse(text);
    } catch {
      structured = undefined;
    }
  }
  return { structured, text, usage: (result.usage ?? {}) as Record<string, unknown> };
}

function runOnce(args: string[], prompt: string, options: ClaudeOptions): Promise<string> {
  const cwd = mkdtempSync(join(tmpdir(), "wallet-agent-claude-"));
  const timeoutMs = options.timeoutMs ?? 180_000;
  return new Promise<string>((resolve, reject) => {
    const child = spawn(options.bin, args, { cwd, env: childEnv(), stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", (error) => {
      reject(new ClaudeError(`cannot start ${options.bin}: ${error.message}`));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (signal === "SIGKILL") reject(new ClaudeError(`claude timed out after ${timeoutMs} ms`, true));
      else if (code !== 0 && !stdout.includes('"type":"result"')) reject(new ClaudeError(`claude exited ${code}: ${stderr.slice(-300)}`, RETRYABLE.test(stderr)));
      else resolve(stdout);
    });
    child.stdin.end(prompt);
  }).finally(() => {
    rmSync(cwd, { recursive: true, force: true });
  });
}

/**
 * One headless Claude Code call with no tools, no MCP servers, no settings and no saved session,
 * returning output that matches `schema`. Retries rate limits, overloads and timeouts with backoff.
 */
export async function callClaude(prompt: string, system: string, schema: object, options: ClaudeOptions): Promise<ClaudeResult> {
  const args = [
    "-p",
    "--model", options.model,
    "--output-format", "stream-json",
    "--verbose",
    "--no-session-persistence",
    "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
    "--disable-slash-commands",
    "--setting-sources", "",
    "--tools", "",
    "--max-turns", "4",
    "--system-prompt", system,
    "--json-schema", JSON.stringify(schema),
  ];
  const retries = options.retries ?? 2;
  for (let attempt = 0; ; attempt++) {
    const started = Date.now();
    try {
      const stdout = await withSlot(options.concurrency ?? 2, 10 * 60_000, () => runOnce(args, prompt, options));
      return { ...parseStream(stdout), durationMs: Date.now() - started };
    } catch (error) {
      if (!(error instanceof ClaudeError) || !error.retryable || attempt >= retries) throw error;
      await new Promise((resolve) => setTimeout(resolve, 5_000 * 3 ** attempt));
    }
  }
}
