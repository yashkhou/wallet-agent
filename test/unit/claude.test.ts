import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { childEnv, parseStream } from "../../src/brain/claude.js";
import { withSlot } from "../../src/brain/slots.js";

const line = (event: object) => JSON.stringify(event);
const init = (apiKeySource: string) => line({ type: "system", subtype: "init", apiKeySource });
const result = (fields: object) => line({ type: "result", is_error: false, result: "", usage: { output_tokens: 9 }, ...fields });

describe("childEnv", () => {
  it("removes API billing credentials and nested-session markers", () => {
    const env = childEnv({
      PATH: "/bin",
      HOME: "/home/x",
      ANTHROPIC_API_KEY: "sk-ant-test",
      ANTHROPIC_AUTH_TOKEN: "token",
      ANTHROPIC_BASE_URL: "https://proxy.example",
      CLAUDECODE: "1",
      CLAUDE_CODE_ENTRYPOINT: "sdk",
      MCP_SERVER: "x",
      CLAUDE_CONFIG_DIR: "/home/x/.claude",
    });
    expect(env).toEqual({ PATH: "/bin", HOME: "/home/x", CLAUDE_CONFIG_DIR: "/home/x/.claude", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" });
  });
});

describe("parseStream", () => {
  it("returns the structured output", () => {
    const out = [init("none"), line({ type: "assistant" }), result({ structured_output: { action: "finish" } })].join("\n");
    expect(parseStream(out).structured).toEqual({ action: "finish" });
  });

  it("falls back to JSON in the result text", () => {
    expect(parseStream(result({ result: '{"a":1}' })).structured).toEqual({ a: 1 });
  });

  it("refuses a run billed to an API key", () => {
    expect(() => parseStream([init("ANTHROPIC_API_KEY"), result({})].join("\n"))).toThrow(/apiKeySource/);
  });

  it("marks rate limits as retryable and other errors as final", () => {
    const limited = (() => {
      try {
        parseStream(result({ is_error: true, result: "API Error: 529 overloaded" }));
      } catch (error) {
        return error;
      }
    })();
    expect(limited).toMatchObject({ retryable: true });
    expect(() => parseStream(result({ is_error: true, result: "bad schema" }))).toThrow(expect.objectContaining({ retryable: false }) as Error);
  });

  it("errors when there is no result event", () => {
    expect(() => parseStream("not json\n")).toThrow(/no result/);
  });
});

describe("withSlot", () => {
  it("never runs more than the limit at once", async () => {
    let running = 0;
    let peak = 0;
    const dir = mkdtempSync(join(tmpdir(), "slots-"));
    const job = () =>
      withSlot(
        2,
        10_000,
        async () => {
          peak = Math.max(peak, ++running);
          await new Promise((resolve) => setTimeout(resolve, 30));
          running--;
        },
        dir,
      );
    await Promise.all([job(), job(), job(), job(), job()]);
    expect(peak).toBe(2);
  });
});
