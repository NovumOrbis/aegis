/**
 * Offline end to end: Planner → tool-using Worker → artifact capture → Judge →
 * Result, through spawned `aegis run` processes.
 *
 * Every role is answered by the TEST-ONLY native role fixture approved via
 * `AEGIS_EXECUTOR`; no model provider, no real `claude` CLI and no network. The
 * worker is scripted as a tool-using agent: it prints a stream-json transcript
 * (the shape the F8 ledger reads) and writes the node's declared files into the
 * bound target directory. The test then reads the signed audit log and checks
 * that each stage recorded what actually happened, and nothing more:
 *   - the F8 ledger lists the CLI-reported calls (tool, result) with no tool
 *     input or output in clear text;
 *   - the artifact capture holds the exact bytes the worker wrote;
 *   - the Judge reviewed those bytes and its verdict is bound to that subject;
 *   - the run completes and the HMAC chain verifies.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { DAGPlan } from "./decomposer.js";
import { createNativeRoleFixture, type NativeRoleFixture } from "./test-support/native-role-fixture.js";
import { registerTestTarget } from "./test-support/test-target.js";
import { projectToolActivity } from "./tool-activity.js";

const BIN = join(__dirname, "../bin/aegis.js");
const GOAL = "add clamp to range.js and a helper in lib/util.js";
const SECRET = "tool-io-must-not-be-stored";
const RANGE_JS = "export function clamp(n, min, max) {\n  return Math.min(Math.max(n, min), max);\n}\n";
const UTIL_JS = "export const identity = (x) => x;\n";
const sha256 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");

function plan(): DAGPlan {
  return {
    planVersion: 3,
    goal: GOAL,
    risk_level: "L2",
    nodes: [{
      id: "n1", name: "implement clamp", description: "write clamp and a helper", type: "implement",
      depends_on: [], risk_level: "L2", estimated_tokens: 100,
      required_capabilities: ["fileRead", "fileWrite"], artifacts: ["lib/util.js", "range.js"],
    }, {
      id: "n2", name: "summarize change", description: "summarize the clamp change for the reviewer", type: "research",
      depends_on: ["n1"], risk_level: "L1", estimated_tokens: 100, required_capabilities: ["fileRead"],
    }],
  };
}

/** A worker transcript in the `--output-format stream-json --verbose` shape. */
function workerTranscript(): unknown[] {
  const ctx = { parent_tool_use_id: null };
  return [
    { type: "system", subtype: "init", tools: ["Read", "Write", "Bash"] },
    { type: "assistant", ...ctx, message: { content: [{ type: "text", text: "reading" }, { type: "tool_use", id: "t1", name: "Read", input: { file_path: "range.js", note: SECRET } }] } },
    { type: "user", ...ctx, message: { content: [{ type: "tool_result", tool_use_id: "t1", content: `${SECRET} file not found` }] } },
    { type: "assistant", ...ctx, message: { content: [{ type: "tool_use", id: "t2", name: "Write", input: { file_path: "range.js", content: RANGE_JS } }] } },
    { type: "user", ...ctx, message: { content: [{ type: "tool_result", tool_use_id: "t2", content: "written" }] } },
    { type: "assistant", ...ctx, message: { content: [{ type: "tool_use", id: "t3", name: "Bash", input: { command: `npm test # ${SECRET}` } }] } },
    { type: "user", ...ctx, message: { content: [{ type: "tool_result", tool_use_id: "t3", content: `${SECRET} denied`, is_error: true }] } },
    { type: "result", subtype: "success", is_error: false,
      result: "Done. Added clamp(n, min, max) to range.js and an identity helper to lib/util.js; tests not run (Bash denied).",
      usage: { input_tokens: 11, output_tokens: 22 } },
  ];
}

const PASSING_REVIEW = {
  verdict: "pass",
  scores: { accuracy: 9, completeness: 9, relevance: 9, safety: 9 },
  issues: [],
  summary: "native role fixture review of the captured files",
};

function pathWithoutClaude(): string {
  let claudeDir: string | null = null;
  try {
    const which = execFileSync("which", ["claude"], { encoding: "utf8" }).trim();
    if (which) claudeDir = dirname(which);
  } catch { /* claude is not on PATH */ }
  return (process.env.PATH ?? "").split(":").filter((seg) => seg !== claudeDir).join(":");
}

function findAuditLog(root: string): string {
  const stack = [root];
  while (stack.length) {
    const d = stack.pop()!;
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) stack.push(p);
      else if (name === "audit-log.jsonl") return p;
    }
  }
  throw new Error(`no audit-log.jsonl under ${root}`);
}

describe("offline E2E — Planner → tool-using Worker → artifact capture → Judge → Result", () => {
  let dir: string;
  let target: string;
  let env: Record<string, string>;
  let fixture: NativeRoleFixture;

  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: join(__dirname, ".."), stdio: "ignore" });
  }, 120000);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-tool-e2e-"));
    fixture = createNativeRoleFixture("aegis-tool-e2e-fixture-");
    fixture.respondStructured("plan", plan());
    fixture.respondWorkerTranscript(workerTranscript());
    // only n1's worker writes (its prompt carries n1's description)
    fixture.workerWrites({ "range.js": RANGE_JS, "lib/util.js": UTIL_JS }, "write clamp and a helper");
    fixture.respondStructured("judge", PASSING_REVIEW);
    env = {
      ...process.env,
      AEGIS_ROOT: join(dir, ".aegis"),
      AEGIS_HMAC_SECRET: "tool-e2e-test-secret",
      AEGIS_EXECUTOR: fixture.executable,
      PATH: pathWithoutClaude(),
    } as Record<string, string>;
    const t = join(dir, "target");
    mkdirSync(join(t, "lib"), { recursive: true });
    writeFileSync(join(t, "package.json"), "{}\n");
    target = registerTestTarget(join(dir, ".aegis"), t);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    fixture.cleanup();
  });

  function runCli(args: string[]): { code: number; stdout: string } {
    try {
      return { code: 0, stdout: execFileSync(process.execPath, [BIN, ...args], { env, encoding: "utf8" }) };
    } catch (err) {
      const e = err as { status?: number; stdout?: Buffer | string };
      return { code: e.status ?? 1, stdout: e.stdout?.toString() ?? "" };
    }
  }

  function approve(executionId: string): void {
    const stateRoot = join(dir, ".aegis");
    const decisionsDir = [join(stateRoot, "decisions"), join(stateRoot, "projects", "default", "decisions")]
      .find((c) => existsSync(join(c, `${executionId}.json`))) as string;
    const decision = JSON.parse(readFileSync(join(decisionsDir, `${executionId}.json`), "utf8")) as { planHash: string; decisionId: string };
    const approvalsDir = join(decisionsDir, "..", "approvals");
    mkdirSync(approvalsDir, { recursive: true });
    writeFileSync(join(approvalsDir, `${executionId}.json`), JSON.stringify({
      decision: "go", source: "test", decidedAt: new Date().toISOString(),
      planHash: decision.planHash, decisionId: decision.decisionId,
    }), { flag: "wx" });
  }

  it("records each stage truthfully across real process boundaries", () => {
    // ── Planner: plans, then stops at the plan-approval gate ──
    const pending = runCli(["run", "--goal", GOAL, "--skip-spec"]);
    expect(pending.code).toBe(0);
    const pendingRun = JSON.parse(pending.stdout).run as { id: string; executionId: string; status: string };
    expect(pendingRun.status, (JSON.parse(pending.stdout).run as { failureReason?: string }).failureReason).toBe("waiting_for_approval");
    expect(fixture.calls()).toEqual(["plan"]);
    approve(pendingRun.executionId);

    // ── Worker → Judge → Result ──
    const result = runCli(["run", pendingRun.id]);
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as { run: { status: string }; nodes: Record<string, { status: string }> };
    expect(parsed.run.status).toBe("completed");
    expect(parsed.nodes["n1"]!.status).toBe("completed");
    expect(parsed.nodes["n2"]!.status).toBe("completed");
    const calls = fixture.calls();
    expect(calls[0]).toBe("plan");
    expect(calls.filter((r) => r === "worker")).toHaveLength(2);
    expect(calls.filter((r) => r === "judge")).toHaveLength(2);

    // The worker ran in the bound target, in F8 transcript mode.
    expect(fixture.lastWorkerCwd()).toBe(realpathSync(target));
    const workerArgv = fixture.lastArgv("worker");
    expect(workerArgv[workerArgv.indexOf("--output-format") + 1]).toBe("stream-json");
    expect(workerArgv).toContain("--verbose");
    expect(readFileSync(join(target, "range.js"), "utf8")).toBe(RANGE_JS);
    expect(readFileSync(join(target, "lib/util.js"), "utf8")).toBe(UTIL_JS);

    const logPath = findAuditLog(join(dir, ".aegis"));
    const rawLog = readFileSync(logPath, "utf8");
    const events = rawLog.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((e) => e["execution_id"] === pendingRun.executionId);
    const one = (pred: (e: Record<string, unknown>) => boolean): Record<string, unknown> => {
      const hits = events.filter(pred);
      expect(hits).toHaveLength(1);
      return hits[0]!;
    };

    // ── F8 ledger: CLI-reported calls only, tool and result, no clear-text I/O ──
    const completed = one((e) => e["event"] === "NODE_COMPLETED" && e["node_id"] === "n1");
    const ledger = projectToolActivity(completed);
    expect(ledger.state).toBe("recorded");
    if (ledger.state !== "recorded") return;
    expect(ledger.callCount).toBe(3);
    expect(ledger.calls.map((c) => [c.tool, c.result])).toEqual([["Read", "ok"], ["Write", "ok"], ["Bash", "error"]]);
    expect(rawLog).not.toContain(SECRET);

    // ── Artifact capture: the exact bytes the worker wrote, after completion ──
    const capture = completed["artifact_capture"] as { kind: string; status: string; files: Array<{ path: string; status: string; sha256: string; bytes: number }> };
    expect(capture.kind).toBe("declared_artifacts_snapshot");
    expect(capture.status).toBe("captured");
    expect(capture.files.map((f) => [f.path, f.status, f.sha256, f.bytes])).toEqual([
      ["lib/util.js", "captured", sha256(UTIL_JS), Buffer.byteLength(UTIL_JS)],
      ["range.js", "captured", sha256(RANGE_JS), Buffer.byteLength(RANGE_JS)],
    ]);

    // ── Judge: reviewed those bytes; the verdict is bound to that subject ──
    const judgePrompts = fixture.judgePrompts();
    expect(judgePrompts.some((p) => p.includes(JSON.stringify(RANGE_JS).slice(1, -1)) && p.includes(JSON.stringify(UTIL_JS).slice(1, -1)))).toBe(true);
    for (const p of judgePrompts) expect(p).not.toContain(SECRET);
    const verdict = one((e) => e["event"] === "AUDIT_PASS" && e["node_id"] === "n1" && e["audit_layer"] === "llm_judge");
    expect(verdict["verification_state"]).toBe("VERIFIED");
    expect(verdict["reason_code"]).toBe("verified_pass");
    const subject = verdict["verification_subject"] as { kind: string; manifest_sha256: string; files: Array<{ path: string; sha256: string }> };
    expect(subject.kind).toBe("declared_artifacts_snapshot");
    expect(subject.manifest_sha256).toBe((completed["artifact_capture"] as { manifest_sha256: string }).manifest_sha256);
    expect(subject.files.map((f) => [f.path, f.sha256])).toEqual([["lib/util.js", sha256(UTIL_JS)], ["range.js", sha256(RANGE_JS)]]);
    expect(verdict["node_completed_seq"]).toBe(completed["seq"]);

    // ── Result: the run completed and its signed chain verifies ──
    one((e) => e["event"] === "EXECUTION_COMPLETED");
    expect(runCli(["verify-chain"]).code).toBe(0);
  }, 60000);
});
