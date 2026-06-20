/**
 * OmnigentExecutor tests (design §15). A real loopback HTTP server stands in for
 * the Omnigent backend, exercising the NDJSON streaming contract end-to-end
 * without mocking fetch.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "http";
import { AddressInfo } from "net";
import {
  createOmnigentExecutor,
  isOmnigentAvailable,
  resolveHarness,
  omnigentConfigFromEnv,
  DEFAULT_OMNIGENT_TIMEOUT,
  type OmnigentConfig,
  type OmnigentStreamChunk,
} from "./omnigent-executor.js";
import type { ExecutorResult } from "./subagent-bridge.js";

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

let server: Server;
let baseUrl: string;
let handler: Handler;

beforeEach(async () => {
  handler = (_req, res) => { res.statusCode = 404; res.end(); };
  server = createServer((req, res) => handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function config(overrides: Partial<OmnigentConfig> = {}): OmnigentConfig {
  return { serverUrl: baseUrl, defaultHarness: "claude", timeout: 5000, ...overrides };
}

function writeChunks(res: ServerResponse, chunks: OmnigentStreamChunk[]): void {
  res.statusCode = 200;
  res.setHeader("content-type", "application/x-ndjson");
  for (const chunk of chunks) res.write(JSON.stringify(chunk) + "\n");
  res.end();
}

describe("createOmnigentExecutor — happy path", () => {
  it("accumulates text chunks and returns output with token counts on done", async () => {
    handler = (_req, res) => writeChunks(res, [
      { type: "text", content: "Hello " },
      { type: "text", content: "world" },
      { type: "done", content: "", tokens: { input: 12, output: 34 } },
    ]);

    const exec = createOmnigentExecutor(config());
    const result = (await exec("do it", ["Read"], "claude-sonnet-4-6")) as ExecutorResult;

    expect(result.output).toBe("Hello world");
    expect(result.inputTokens).toBe(12);
    expect(result.outputTokens).toBe(34);
  });

  it("returns output without token fields when done carries no usage", async () => {
    handler = (_req, res) => writeChunks(res, [
      { type: "text", content: "only text" },
      { type: "done", content: "" },
    ]);

    const exec = createOmnigentExecutor(config());
    const result = (await exec("do it", [], "claude-sonnet-4-6")) as ExecutorResult;

    expect(result.output).toBe("only text");
    expect(result.inputTokens).toBeUndefined();
    expect(result.outputTokens).toBeUndefined();
  });

  it("ignores tool_call chunks in the accumulated output", async () => {
    handler = (_req, res) => writeChunks(res, [
      { type: "text", content: "before " },
      { type: "tool_call", content: "Read(src/x.ts)" },
      { type: "text", content: "after" },
      { type: "done", content: "", tokens: { input: 1, output: 2 } },
    ]);

    const exec = createOmnigentExecutor(config());
    const result = (await exec("do it", [], "m")) as ExecutorResult;
    expect(result.output).toBe("before after");
  });

  it("sends the harness, prompt, tools, and model in the request body", async () => {
    let received: unknown;
    handler = (req, res) => {
      let raw = "";
      req.on("data", (c) => { raw += c; });
      req.on("end", () => {
        received = JSON.parse(raw);
        writeChunks(res, [{ type: "done", content: "", tokens: { input: 0, output: 0 } }]);
      });
    };

    const exec = createOmnigentExecutor(config({ defaultHarness: "codex" }));
    await exec("the task prompt", ["Read", "Write"], "claude-opus-4-8");

    expect(received).toMatchObject({
      harness: "codex",
      prompt: "the task prompt",
      tools: ["Read", "Write"],
      model: "claude-opus-4-8",
    });
  });
});

describe("createOmnigentExecutor — failures", () => {
  it("throws when the stream contains an error chunk", async () => {
    handler = (_req, res) => writeChunks(res, [
      { type: "text", content: "partial" },
      { type: "error", content: "harness crashed" },
    ]);

    const exec = createOmnigentExecutor(config());
    await expect(exec("do it", [], "m")).rejects.toThrow(/harness crashed/);
  });

  it("throws a clear error when the server is unreachable (no silent fallback)", async () => {
    // Point at a port nothing is listening on.
    const exec = createOmnigentExecutor({ serverUrl: "http://127.0.0.1:1", defaultHarness: "claude", timeout: 2000 });
    await expect(exec("do it", [], "m")).rejects.toThrow(/unreachable/i);
  });

  it("throws on a non-2xx HTTP status", async () => {
    handler = (_req, res) => { res.statusCode = 500; res.end("boom"); };
    const exec = createOmnigentExecutor(config());
    await expect(exec("do it", [], "m")).rejects.toThrow(/HTTP 500/);
  });

  it("throws a timeout error when the session exceeds the configured timeout", async () => {
    handler = (_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "application/x-ndjson");
      res.write(JSON.stringify({ type: "text", content: "slow..." }) + "\n");
      // Never send `done` — let the executor's timeout fire.
    };

    const exec = createOmnigentExecutor(config({ timeout: 150 }));
    await expect(exec("do it", [], "m")).rejects.toThrow(/timed out/i);
  });
});

describe("isOmnigentAvailable", () => {
  it("returns true when /api/health answers 200", async () => {
    handler = (req, res) => {
      if (req.url === "/api/health") { res.statusCode = 200; res.end("ok"); }
      else { res.statusCode = 404; res.end(); }
    };
    expect(await isOmnigentAvailable(config())).toBe(true);
  });

  it("returns false when /api/health answers 500", async () => {
    handler = (req, res) => {
      if (req.url === "/api/health") { res.statusCode = 500; res.end("bad"); }
      else { res.statusCode = 404; res.end(); }
    };
    expect(await isOmnigentAvailable(config())).toBe(false);
  });

  it("returns false when the server is unreachable", async () => {
    expect(await isOmnigentAvailable({ serverUrl: "http://127.0.0.1:1", defaultHarness: "claude", timeout: 2000 })).toBe(false);
  });
});

describe("omnigentConfigFromEnv — activation (§15.9)", () => {
  it("returns null when OMNIGENT_SERVER_URL is unset (zero behavior change)", () => {
    expect(omnigentConfigFromEnv({})).toBeNull();
  });

  it("builds a config from OMNIGENT_SERVER_URL with sensible defaults", () => {
    const cfg = omnigentConfigFromEnv({ OMNIGENT_SERVER_URL: "http://omni.local" });
    expect(cfg).not.toBeNull();
    expect(cfg!.serverUrl).toBe("http://omni.local");
    expect(cfg!.defaultHarness).toBe("claude");
    expect(cfg!.timeout).toBe(DEFAULT_OMNIGENT_TIMEOUT);
  });

  it("honors OMNIGENT_DEFAULT_HARNESS and OMNIGENT_TIMEOUT overrides", () => {
    const cfg = omnigentConfigFromEnv({
      OMNIGENT_SERVER_URL: "http://omni.local",
      OMNIGENT_DEFAULT_HARNESS: "codex",
      OMNIGENT_TIMEOUT: "1234",
    });
    expect(cfg!.defaultHarness).toBe("codex");
    expect(cfg!.timeout).toBe(1234);
  });

  it("falls back to the default timeout for a non-numeric OMNIGENT_TIMEOUT", () => {
    const cfg = omnigentConfigFromEnv({ OMNIGENT_SERVER_URL: "http://omni.local", OMNIGENT_TIMEOUT: "abc" });
    expect(cfg!.timeout).toBe(DEFAULT_OMNIGENT_TIMEOUT);
  });
});

describe("resolveHarness", () => {
  it("prefers an explicit NodePolicy.harness override", () => {
    expect(resolveHarness("implement", { harness: "codex" })).toBe("codex");
  });

  it("falls back to the node-type default mapping", () => {
    expect(resolveHarness("research")).toBe("claude");
    expect(resolveHarness("deliver")).toBe("claude");
  });

  it("defaults to claude for an unknown node type", () => {
    expect(resolveHarness("mystery")).toBe("claude");
  });

  it("ignores an empty-string harness and uses the default", () => {
    expect(resolveHarness("implement", { harness: "" })).toBe("claude");
  });
});
