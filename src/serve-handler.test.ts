/**
 * W2.1 unit tests: createServeHandler invoked directly with mock req/res.
 * Every error-table row E1–E9, the preset table, usage math, streaming
 * sequence, async+poll, concurrency, and auth — all with a deterministic
 * governed Plan adapter transport (zero real API calls).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, readFileSync, rmSync, writeFileSync } from "fs";
import { EventEmitter } from "events";
import type { IncomingMessage, ServerResponse } from "http";
import { boundTestContext } from "./test-support/test-target.js";
import { createServeHandler, extractDeliverable, type ServeOptions } from "./serve-handler.js";
import { AuditLog } from "./audit-log.js";

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
import type { AgentExecutor } from "./subagent-bridge.js";
import type { DAGPlan } from "./decomposer.js";

const ROOT = ".aegis/test-serve-handler";
const SECRET = "serve-handler-test-secret";

beforeEach(() => {
  if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
  process.env["AEGIS_HMAC_SECRET"] = SECRET;
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "");
  delete process.env["AEGIS_SERVE_TOKEN"];
});
afterEach(() => {
  if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
  vi.unstubAllEnvs();
  delete process.env["AEGIS_HMAC_SECRET"];
  delete process.env["AEGIS_SERVE_TOKEN"];
});

function ctx() {
  return boundTestContext("serve", ROOT);
}

function samplePlan(goal: string): DAGPlan {
  return {
    planVersion: 3,
    goal,
    risk_level: "L2",
    nodes: [
      { id: "n1", name: "alpha", description: "research alpha", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100, required_capabilities: ["fileRead"] },
      { id: "n2", name: "beta", description: "deliver beta", type: "deliver", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 100, required_capabilities: ["fileRead"] },
    ],
  };
}

/** Legacy fetcher retained for negative/compatibility coverage; it is not Plan authority. */
function stubDecomposeFetcher(plan: DAGPlan, usage = { input_tokens: 11, output_tokens: 7 }): typeof fetch {
  return (async () =>
    new Response(
      JSON.stringify({ content: [{ type: "text", text: JSON.stringify(plan) }], usage }),
      { status: 200 }
    )) as unknown as typeof fetch;
}

function stubExecutor(): AgentExecutor {
  return async () => "the deliverable output";
}

function neverExecutor(): AgentExecutor {
  return async () => new Promise<string>(() => {});
}

const TEST_SERVE_TOKEN = "test-serve-handler-token";

function baseOptions(goal: string, extra: Partial<ServeOptions> = {}): ServeOptions {
  return {
    decompose: { apiKey: "test-key", fetcher: stubDecomposeFetcher(samplePlan(goal)) },
    testRoleTransport: async ({ authority }) => {
      if (authority.role !== "plan_agent") throw new Error(`unexpected role ${authority.role}`);
      return JSON.stringify(samplePlan(goal));
    },
    testExecutorTransport: stubExecutor(),
    token: TEST_SERVE_TOKEN,
    ...extra,
  };
}

// ── Mock req/res ────────────────────────────────────────────────────────────

class MockReq extends EventEmitter {
  method: string;
  url: string;
  headers: Record<string, string>;
  constructor(method: string, url: string, headers: Record<string, string> = {}) {
    super();
    this.method = method;
    this.url = url;
    // default to a loopback Host so origin guard passes unless overridden
    this.headers = { host: "127.0.0.1:8088", ...headers };
  }
  destroy(): void { this.emit("close"); }
}

interface Captured {
  status: number;
  headers: Record<string, string>;
  chunks: string[];
  body: string;
  ended: boolean;
}

class MockRes extends EventEmitter {
  statusCode = 0;
  headers: Record<string, string> = {};
  chunks: string[] = [];
  ended = false;
  headersSent = false;
  writableEnded = false;
  private done!: () => void;
  readonly finished: Promise<Captured>;
  constructor() {
    super();
    this.finished = new Promise<Captured>((resolve) => {
      this.done = () => resolve({
        status: this.statusCode, headers: this.headers,
        chunks: this.chunks, body: this.chunks.join(""), ended: this.ended,
      });
    });
  }
  writeHead(status: number, headers: Record<string, string> = {}): this {
    this.statusCode = status; this.headers = { ...this.headers, ...headers };
    this.headersSent = true; return this;
  }
  write(chunk: string): boolean { this.chunks.push(chunk); return true; }
  end(chunk?: string): void {
    if (chunk) this.chunks.push(chunk);
    this.ended = true; this.writableEnded = true;
    this.emit("close"); this.done();
  }
}

function fire(handler: Handler, req: MockReq, res: MockRes, body?: string): Promise<Captured> {
  handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
  if (req.method === "POST") {
    if (body !== undefined) req.emit("data", Buffer.from(body));
    req.emit("end");
  }
  return res.finished;
}

const jsonHeaders = {
  "content-type": "application/json",
  "authorization": `Bearer ${TEST_SERVE_TOKEN}`,
};

// ── Preset table + happy path ────────────────────────────────────────────────

describe("serve — preset table + non-streaming happy path", () => {
  for (const [model, autonomy] of [["aegis", "guarded"], ["aegis-full", "full"], ["aegis-careful", "manual"]] as const) {
    it(`model "${model}" maps to autonomy "${autonomy}" and completes`, async () => {
      const h = createServeHandler(ctx(), baseOptions("Build a thing"));
      const res = new MockRes();
      const cap = await fire(h, new MockReq("POST", "/v1/chat/completions", jsonHeaders), res,
        JSON.stringify({ model, messages: [{ role: "user", content: "Build a thing" }] }));
      expect(cap.status).toBe(200);
      const payload = JSON.parse(cap.body);
      expect(payload.choices[0].message.role).toBe("assistant");
      expect(payload.choices[0].message.content).toContain("deliverable");
      expect(payload.choices[0].finish_reason).toBe("stop");
      expect(payload.system_fingerprint).toBe("aegis-skipspec");
      expect(payload.object).toBe("chat.completion");
    });
  }

  it("usage: work tokens from COST_SUMMARY, orchestration tokens stay truthful when Plan usage is not reported", async () => {
    const h = createServeHandler(ctx(), baseOptions("Build a thing"));
    const res = new MockRes();
    const cap = await fire(h, new MockReq("POST", "/v1/chat/completions", jsonHeaders), res,
      JSON.stringify({ model: "aegis", messages: [{ role: "user", content: "Build a thing" }] }));
    const u = JSON.parse(cap.body).usage;
    expect(u.total_tokens).toBe(u.prompt_tokens + u.completion_tokens);
    expect(u.aegis.work_tokens).toBe(u.total_tokens);
    expect(u.aegis.orchestration_tokens).toBe(0); // governed adapter does not report provider usage
    expect(typeof u.aegis.cost_usd).toBe("number");
    expect(typeof u.aegis.quality_score).toBe("number");
    expect(["VERIFIED", "UNVERIFIED", "SKIPPED", "UNKNOWN_LEGACY"]).toContain(u.aegis.verification_state);
    expect(typeof u.aegis.reason_code).toBe("string");
    expect(u.aegis.execution_id).toMatch(/^exec_/);
  });

  it("keeps the trusted Serve boundary exempt from the run-level plan gate", async () => {
    const h = createServeHandler(ctx(), baseOptions("Build a thing", { requirePlanApproval: true }));
    const res = new MockRes();
    const cap = await fire(h, new MockReq("POST", "/v1/chat/completions", jsonHeaders), res,
      JSON.stringify({ model: "aegis", messages: [{ role: "user", content: "Build a thing" }] }));
    expect(cap.status).toBe(200);
    expect(JSON.parse(cap.body).choices[0].finish_reason).toBe("stop");
  });
});

// ── Error table E1–E6 (POST) ─────────────────────────────────────────────────

describe("serve — error table", () => {
  it("E1: unknown model → 404 model_not_found", async () => {
    const h = createServeHandler(ctx(), baseOptions("g"));
    const res = new MockRes();
    const cap = await fire(h, new MockReq("POST", "/v1/chat/completions", jsonHeaders), res,
      JSON.stringify({ model: "gpt-4", messages: [{ role: "user", content: "hi" }] }));
    expect(cap.status).toBe(404);
    expect(JSON.parse(cap.body).error.code).toBe("model_not_found");
  });

  it("E2: non-JSON body → 400 invalid_json", async () => {
    const h = createServeHandler(ctx(), baseOptions("g"));
    const res = new MockRes();
    const cap = await fire(h, new MockReq("POST", "/v1/chat/completions", jsonHeaders), res, "{not json");
    expect(cap.status).toBe(400);
    expect(JSON.parse(cap.body).error.code).toBe("invalid_json");
  });

  it("E2: JSON null body → 400 invalid_json (constraint 9 null-check)", async () => {
    const h = createServeHandler(ctx(), baseOptions("g"));
    const res = new MockRes();
    const cap = await fire(h, new MockReq("POST", "/v1/chat/completions", jsonHeaders), res, "null");
    expect(cap.status).toBe(400);
    expect(JSON.parse(cap.body).error.code).toBe("invalid_json");
  });

  it("E3: no user message → 400 invalid_messages", async () => {
    const h = createServeHandler(ctx(), baseOptions("g"));
    const res = new MockRes();
    const cap = await fire(h, new MockReq("POST", "/v1/chat/completions", jsonHeaders), res,
      JSON.stringify({ model: "aegis", messages: [{ role: "system", content: "x" }] }));
    expect(cap.status).toBe(400);
    expect(JSON.parse(cap.body).error.code).toBe("invalid_messages");
  });

  it("E3: array content → 400 invalid_messages", async () => {
    const h = createServeHandler(ctx(), baseOptions("g"));
    const res = new MockRes();
    const cap = await fire(h, new MockReq("POST", "/v1/chat/completions", jsonHeaders), res,
      JSON.stringify({ model: "aegis", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }));
    expect(cap.status).toBe(400);
    expect(JSON.parse(cap.body).error.code).toBe("invalid_messages");
  });

  it("E4: oversized body → 413 payload_too_large", async () => {
    const h = createServeHandler(ctx(), baseOptions("g"));
    const res = new MockRes();
    const req = new MockReq("POST", "/v1/chat/completions", jsonHeaders);
    handlerFireOversize(h, req, res);
    const cap = await res.finished;
    expect(cap.status).toBe(413);
    expect(JSON.parse(cap.body).error.code).toBe("payload_too_large");
  });

  it("E5: cross-origin Host → 403 forbidden_origin", async () => {
    const h = createServeHandler(ctx(), baseOptions("g"));
    const res = new MockRes();
    const cap = await fire(h, new MockReq("POST", "/v1/chat/completions", { ...jsonHeaders, host: "evil.example.com" }), res,
      JSON.stringify({ model: "aegis", messages: [{ role: "user", content: "hi" }] }));
    expect(cap.status).toBe(403);
    expect(JSON.parse(cap.body).error.code).toBe("forbidden_origin");
  });

  it("E5: cross-origin Origin header → 403 forbidden_origin", async () => {
    const h = createServeHandler(ctx(), baseOptions("g"));
    const res = new MockRes();
    const cap = await fire(h, new MockReq("POST", "/v1/chat/completions", { ...jsonHeaders, origin: "https://attacker.example.com" }), res,
      JSON.stringify({ model: "aegis", messages: [{ role: "user", content: "hi" }] }));
    expect(cap.status).toBe(403);
    expect(JSON.parse(cap.body).error.code).toBe("forbidden_origin");
  });
});

// helper: drive an oversized body through readBodyCapped
function handlerFireOversize(h: Handler, req: MockReq, res: MockRes): void {
  h(req as unknown as IncomingMessage, res as unknown as ServerResponse);
  req.emit("data", Buffer.from("x".repeat(1_048_577)));
  // readBodyCapped calls req.destroy() → close; no "end" needed
}

// ── Auth E6 ──────────────────────────────────────────────────────────────────

describe("serve — bearer auth (E6)", () => {
  it("token set + no bearer → 401 invalid_api_key", async () => {
    const h = createServeHandler(ctx(), baseOptions("g", { token: "sekret" }));
    const res = new MockRes();
    const cap = await fire(h, new MockReq("POST", "/v1/chat/completions", jsonHeaders), res,
      JSON.stringify({ model: "aegis", messages: [{ role: "user", content: "hi" }] }));
    expect(cap.status).toBe(401);
    expect(JSON.parse(cap.body).error.code).toBe("invalid_api_key");
  });

  it("token set + wrong bearer → 401", async () => {
    const h = createServeHandler(ctx(), baseOptions("g", { token: "sekret" }));
    const res = new MockRes();
    const cap = await fire(h, new MockReq("POST", "/v1/chat/completions", { ...jsonHeaders, authorization: "Bearer nope" }), res,
      JSON.stringify({ model: "aegis", messages: [{ role: "user", content: "hi" }] }));
    expect(cap.status).toBe(401);
  });

  it("token set + correct bearer → 200", async () => {
    const h = createServeHandler(ctx(), baseOptions("Build a thing", { token: "sekret" }));
    const res = new MockRes();
    const cap = await fire(h, new MockReq("POST", "/v1/chat/completions", { ...jsonHeaders, authorization: "Bearer sekret" }), res,
      JSON.stringify({ model: "aegis", messages: [{ role: "user", content: "Build a thing" }] }));
    expect(cap.status).toBe(200);
  });

  it("no token configured → auth is still required (401)", async () => {
    // createServeHandler with no token option: token is undefined → mandatory auth always fails.
    const h = createServeHandler(ctx(), { decompose: baseOptions("Build a thing").decompose!, testExecutorTransport: stubExecutor() });
    const res = new MockRes();
    const cap = await fire(h, new MockReq("POST", "/v1/chat/completions", { "content-type": "application/json" }), res,
      JSON.stringify({ model: "aegis", messages: [{ role: "user", content: "Build a thing" }] }));
    expect(cap.status).toBe(401);
    expect(JSON.parse(cap.body).error.code).toBe("invalid_api_key");
  });

  it("the token value never appears in any error body", async () => {
    const h = createServeHandler(ctx(), baseOptions("g", { token: "super-secret-value" }));
    const res = new MockRes();
    const cap = await fire(h, new MockReq("POST", "/v1/chat/completions", jsonHeaders), res,
      JSON.stringify({ model: "aegis", messages: [{ role: "user", content: "hi" }] }));
    expect(cap.body).not.toContain("super-secret-value");
  });
});

// ── E7: run failure ──────────────────────────────────────────────────────────

describe("serve — run failure (E7)", () => {
  it("decompose failure → 500 run_failed", async () => {
    const failFetcher = (async () => new Response("bad", { status: 500 })) as unknown as typeof fetch;
    const h = createServeHandler(ctx(), { decompose: { apiKey: "k", fetcher: failFetcher }, testExecutorTransport: stubExecutor(), token: TEST_SERVE_TOKEN });
    const res = new MockRes();
    const cap = await fire(h, new MockReq("POST", "/v1/chat/completions", jsonHeaders), res,
      JSON.stringify({ model: "aegis", messages: [{ role: "user", content: "hi" }] }));
    expect(cap.status).toBe(500);
    expect(JSON.parse(cap.body).error.code).toBe("run_failed");
  });

  it("governed Plan adapter failure is fail-closed and never falls back to the injected fetcher", async () => {
    let fetchCalls = 0;
    const injectedFetcher = (async () => {
      fetchCalls += 1;
      return new Response("injected fetcher must not be used", { status: 200 });
    }) as unknown as typeof fetch;
    const h = createServeHandler(ctx(), {
      decompose: { fetcher: injectedFetcher },
      testRoleTransport: async () => { throw new Error("governed Plan adapter failed"); },
      testExecutorTransport: stubExecutor(),
      token: TEST_SERVE_TOKEN,
    });
    const res = new MockRes();
    const cap = await fire(h, new MockReq("POST", "/v1/chat/completions", jsonHeaders), res,
      JSON.stringify({ model: "aegis", messages: [{ role: "user", content: "hi" }] }));
    expect(cap.status).toBe(500);
    expect(JSON.parse(cap.body).error.code).toBe("run_failed");
    expect(fetchCalls).toBe(0);
  });
});

// ── Streaming ────────────────────────────────────────────────────────────────

describe("serve — streaming", () => {
  it("emits node deltas, a deliverable delta, a finish chunk, then [DONE]", async () => {
    const h = createServeHandler(ctx(), baseOptions("Build a thing", { streamPollMs: 20 }));
    const res = new MockRes();
    const cap = await fire(h, new MockReq("POST", "/v1/chat/completions", jsonHeaders), res,
      JSON.stringify({ model: "aegis", stream: true, messages: [{ role: "user", content: "Build a thing" }] }));
    expect(cap.headers["Content-Type"]).toBe("text/event-stream");
    const body = cap.body;
    expect(body).toContain('"delta":{"role":"assistant"}'); // role-first chunk
    expect(body).toMatch(/\[aegis\] node n\d+ /); // at least one node delta
    expect(body).toContain('"finish_reason":"stop"');
    expect(body.trimEnd().endsWith("data: [DONE]")).toBe(true);
  });
});

// ── Serve-level timeout ──────────────────────────────────────────────────────

describe("serve — request timeout", () => {
  it("sync request returns a stable OpenAI-compatible timeout error", async () => {
    const h = createServeHandler(ctx(), baseOptions("Build slowly", {
      testExecutorTransport: neverExecutor(),
      timeoutMs: 20,
    }));
    const res = new MockRes();
    const cap = await fire(h, new MockReq("POST", "/v1/chat/completions", jsonHeaders), res,
      JSON.stringify({ model: "aegis", messages: [{ role: "user", content: "Build slowly" }] }));

    expect(cap.status).toBe(504);
    expect(JSON.parse(cap.body)).toEqual({
      error: {
        message: "request exceeded serve timeout",
        type: "server_error",
        code: "timeout",
      },
    });
  });

  it("streaming request emits an SSE error event and closes deterministically", async () => {
    const h = createServeHandler(ctx(), baseOptions("Stream slowly", {
      testExecutorTransport: neverExecutor(),
      streamPollMs: 5,
      timeoutMs: 20,
    }));
    const res = new MockRes();
    const cap = await fire(h, new MockReq("POST", "/v1/chat/completions", jsonHeaders), res,
      JSON.stringify({ model: "aegis", stream: true, messages: [{ role: "user", content: "Stream slowly" }] }));

    expect(cap.status).toBe(200);
    expect(cap.headers["Content-Type"]).toBe("text/event-stream");
    expect(cap.body).toContain("event: error");
    expect(cap.body).toContain('"code":"timeout"');
    expect(cap.body).toContain('"message":"request exceeded serve timeout"');
    expect(cap.body.trimEnd().endsWith("data: [DONE]")).toBe(true);
  });

  it("timeout errors do not leak bearer secrets or internal stack details", async () => {
    const secret = "super-secret-timeout-token";
    const h = createServeHandler(ctx(), baseOptions("Build slowly", {
      testExecutorTransport: neverExecutor(),
      timeoutMs: 20,
      token: secret,
    }));
    const res = new MockRes();
    const cap = await fire(
      h,
      new MockReq("POST", "/v1/chat/completions", { ...jsonHeaders, authorization: `Bearer ${secret}` }),
      res,
      JSON.stringify({ model: "aegis", messages: [{ role: "user", content: "Build slowly" }] })
    );

    expect(cap.status).toBe(504);
    expect(cap.body).not.toContain(secret);
    expect(cap.body).not.toContain("stack");
    expect(cap.body).not.toContain("Error:");
  });

  it("normal completion still succeeds before the serve timeout", async () => {
    const h = createServeHandler(ctx(), baseOptions("Build a thing", { timeoutMs: 1_000 }));
    const res = new MockRes();
    const cap = await fire(h, new MockReq("POST", "/v1/chat/completions", jsonHeaders), res,
      JSON.stringify({ model: "aegis", messages: [{ role: "user", content: "Build a thing" }] }));

    expect(cap.status).toBe(200);
    expect(JSON.parse(cap.body).choices[0].message.content).toContain("deliverable");
  });
});

// ── Async + poll (E8/E9) ─────────────────────────────────────────────────────

describe("serve — async mode + poll route", () => {
  it("x-aegis-async returns 202 with ids, then poll reaches terminal completion", async () => {
    const c = ctx();
    const h = createServeHandler(c, baseOptions("Build a thing", { streamPollMs: 10 }));
    const res = new MockRes();
    const cap = await fire(h, new MockReq("POST", "/v1/chat/completions", { ...jsonHeaders, "x-aegis-async": "true" }), res,
      JSON.stringify({ model: "aegis", messages: [{ role: "user", content: "Build a thing" }] }));
    expect(cap.status).toBe(202);
    const { run_id, execution_id } = JSON.parse(cap.body);
    expect(run_id).toMatch(/^run_/);
    expect(execution_id).toMatch(/^exec_/);

    // Poll until terminal.
    let terminal = false;
    for (let i = 0; i < 100 && !terminal; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const pres = new MockRes();
      await fire(h, new MockReq("GET", `/aegis/v1/runs/${run_id}`, { "authorization": `Bearer ${TEST_SERVE_TOKEN}` }), pres);
      const pj = JSON.parse((await pres.finished).body);
      terminal = pj.terminal;
      if (terminal) {
        expect(pj.completion).not.toBeNull();
        expect(pj.completion.choices[0].message.content).toContain("deliverable");
        expect(pj.run.quality).toMatchObject({
          verificationState: expect.any(String),
          reasonCode: expect.any(String),
        });
        expect(pj.completion.usage.aegis.quality_score).toBe(pj.run.quality.score);
        expect(pj.completion.usage.aegis.verification_state).toBe(pj.run.quality.verificationState);
        expect(pj.completion.usage.aegis.reason_code).toBe(pj.run.quality.reasonCode);
      }
    }
    expect(terminal).toBe(true);
  });

  it("E8: invalid run_id on poll → 400 invalid_run_id", async () => {
    const h = createServeHandler(ctx(), baseOptions("g"));
    const res = new MockRes();
    await fire(h, new MockReq("GET", "/aegis/v1/runs/..%2f..%2fetc", { "authorization": `Bearer ${TEST_SERVE_TOKEN}` }), res);
    const cap = await res.finished;
    expect(cap.status).toBe(400);
    expect(JSON.parse(cap.body).error.code).toBe("invalid_run_id");
  });

  it("E9: valid-shape unknown run_id on poll → 404 run_not_found", async () => {
    const h = createServeHandler(ctx(), baseOptions("g"));
    const res = new MockRes();
    await fire(h, new MockReq("GET", "/aegis/v1/runs/run_00000000-0000-0000-0000-000000000000", { "authorization": `Bearer ${TEST_SERVE_TOKEN}` }), res);
    const cap = await res.finished;
    expect(cap.status).toBe(404);
    expect(JSON.parse(cap.body).error.code).toBe("run_not_found");
  });
});

// ── Concurrency (R3) ─────────────────────────────────────────────────────────

describe("serve — concurrency", () => {
  it("two concurrent non-streaming requests produce distinct run_ids and both complete", async () => {
    const h = createServeHandler(ctx(), baseOptions("Build a thing"));
    const mk = () => {
      const res = new MockRes();
      return fire(h, new MockReq("POST", "/v1/chat/completions", jsonHeaders), res,
        JSON.stringify({ model: "aegis", messages: [{ role: "user", content: "Build a thing" }] }));
    };
    const [a, b] = await Promise.all([mk(), mk()]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const ea = JSON.parse(a.body).usage.aegis.execution_id;
    const eb = JSON.parse(b.body).usage.aegis.execution_id;
    expect(ea).not.toBe(eb);
  });
});

// ── Adversarial / edge coverage ──────────────────────────────────────────────

describe("serve — adversarial edges", () => {
  it("a forged chain-invalid completion never becomes response content", () => {
    const context = ctx();
    const executionId = "exec_serveforged01";
    const log = new AuditLog(context.auditLogPath);
    log.append("NODE_COMPLETED", executionId, {
      node_id: "n1",
      output_path: "/tmp/attacker",
      output_sha256: "a".repeat(64),
      output_bytes: 8,
      output_preview: "ATTACKER-CHOSEN-DELIVERABLE",
    });
    writeFileSync(
      context.auditLogPath,
      readFileSync(context.auditLogPath, "utf8").replace('"node_id":"n1"', '"node_id":"n9"')
    );

    const content = extractDeliverable(context, {} as never, log, executionId);
    expect(content).toContain("audit chain is invalid");
    expect(content).not.toContain("ATTACKER-CHOSEN-DELIVERABLE");
  });

  it("labels a valid-chain preview as non-authoritative when output verification fails", () => {
    const context = ctx();
    const executionId = "exec_servepreview01";
    const log = new AuditLog(context.auditLogPath);
    log.append("NODE_COMPLETED", executionId, {
      node_id: "n1",
      output_path: `${context.outputsDir}/${executionId}/n1/n1.txt`,
      output_sha256: "a".repeat(64),
      output_bytes: 7,
      output_preview: "PREVIEW-ONLY",
    });

    const content = extractDeliverable(context, {} as never, log, executionId);
    expect(content).toBe("[aegis] non-authoritative output preview:\nPREVIEW-ONLY");
  });

  it("E7: a node-execution failure (not just decompose) → 500 run_failed", async () => {
    const throwingExecutor: AgentExecutor = async () => { throw new Error("node blew up"); };
    const h = createServeHandler(ctx(), {
      decompose: { apiKey: "k", fetcher: stubDecomposeFetcher(samplePlan("g")) },
      testExecutorTransport: throwingExecutor,
      token: TEST_SERVE_TOKEN,
    });
    const res = new MockRes();
    const cap = await fire(h, new MockReq("POST", "/v1/chat/completions", jsonHeaders), res,
      JSON.stringify({ model: "aegis", messages: [{ role: "user", content: "g" }] }));
    expect(cap.status).toBe(500);
    expect(JSON.parse(cap.body).error.code).toBe("run_failed");
  });

  it("streaming: a run failure still closes the stream (failure delta + [DONE], no hang)", async () => {
    const failFetcher = (async () => new Response("bad", { status: 500 })) as unknown as typeof fetch;
    const h = createServeHandler(ctx(), { decompose: { apiKey: "k", fetcher: failFetcher }, testExecutorTransport: stubExecutor(), streamPollMs: 15, token: TEST_SERVE_TOKEN });
    const res = new MockRes();
    const cap = await fire(h, new MockReq("POST", "/v1/chat/completions", jsonHeaders), res,
      JSON.stringify({ model: "aegis", stream: true, messages: [{ role: "user", content: "g" }] }));
    expect(cap.body).toContain("[aegis] run failed");
    expect(cap.body.trimEnd().endsWith("data: [DONE]")).toBe(true);
  });

  it("auth: a malformed Authorization header (no 'Bearer ' prefix) → 401", async () => {
    const h = createServeHandler(ctx(), baseOptions("g", { token: "sekret" }));
    const res = new MockRes();
    const cap = await fire(h, new MockReq("POST", "/v1/chat/completions", { ...jsonHeaders, authorization: "sekret" }), res,
      JSON.stringify({ model: "aegis", messages: [{ role: "user", content: "hi" }] }));
    expect(cap.status).toBe(401);
  });

  it("origin: Origin header literally 'null' is rejected (sandboxed-iframe CSRF)", async () => {
    // Origin: null is sent by sandboxed iframes and must not receive loopback authority.
    const h = createServeHandler(ctx(), baseOptions("Build a thing"));
    const res = new MockRes();
    const cap = await fire(h, new MockReq("POST", "/v1/chat/completions", { ...jsonHeaders, origin: "null" }), res,
      JSON.stringify({ model: "aegis", messages: [{ role: "user", content: "Build a thing" }] }));
    expect(cap.status).toBe(403);
  });

  it("usage: orchestration_tokens is 0 when the decompose response carries no usage", async () => {
    let fetchCalls = 0;
    const noUsageFetcher = (async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(samplePlan("Build a thing")) }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const h = createServeHandler(ctx(), {
      decompose: { apiKey: "k", fetcher: noUsageFetcher },
      testRoleTransport: async () => JSON.stringify(samplePlan("Build a thing")),
      testExecutorTransport: stubExecutor(),
      token: TEST_SERVE_TOKEN,
    });
    const res = new MockRes();
    const cap = await fire(h, new MockReq("POST", "/v1/chat/completions", jsonHeaders), res,
      JSON.stringify({ model: "aegis", messages: [{ role: "user", content: "Build a thing" }] }));
    expect(cap.status).toBe(200);
    expect(JSON.parse(cap.body).usage.aegis.orchestration_tokens).toBe(0);
    expect(fetchCalls).toBe(0);
  });

  it("async: two async requests return distinct run_ids and execution_ids", async () => {
    const h = createServeHandler(ctx(), baseOptions("Build a thing", { streamPollMs: 10 }));
    const mk = () => {
      const res = new MockRes();
      return fire(h, new MockReq("POST", "/v1/chat/completions", { ...jsonHeaders, "x-aegis-async": "true" }), res,
        JSON.stringify({ model: "aegis", messages: [{ role: "user", content: "Build a thing" }] }));
    };
    const [a, b] = await Promise.all([mk(), mk()]);
    const ja = JSON.parse(a.body);
    const jb = JSON.parse(b.body);
    expect(ja.run_id).not.toBe(jb.run_id);
    expect(ja.execution_id).not.toBe(jb.execution_id);
  });
});

// ── Routing ──────────────────────────────────────────────────────────────────

describe("serve — routing", () => {
  it("unknown route → 404", async () => {
    const h = createServeHandler(ctx(), baseOptions("g"));
    const res = new MockRes();
    const cap = await fire(h, new MockReq("GET", "/nope", { "authorization": `Bearer ${TEST_SERVE_TOKEN}` }), res);
    expect(cap.status).toBe(404);
  });
});
