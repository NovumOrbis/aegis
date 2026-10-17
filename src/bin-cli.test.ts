/**
 * Regression: the `verify-chain` and `replay` CLI commands must be wired into
 * bin/aegis.js. Both wrap already-tested engine methods, so these tests assert
 * the dispatch + output contract end-to-end against the spawned CLI.
 *
 * The CLI runs as a separate node process and imports the *compiled* engine
 * from dist/, so we build once before the suite (vitest itself runs against
 * src/ via vite, leaving dist/ potentially stale).
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { AuditLog, type EventType } from "./audit-log.js";

const ROOT = process.cwd();
const BIN = join(ROOT, "bin", "aegis.js");
const SECRET = "cli-test-secret";

interface CliResult { code: number; stdout: string; stderr: string }

function runCli(args: string[], logPath: string): CliResult {
  const env = { ...process.env, AEGIS_ROOT: dirname(logPath), AEGIS_AUDIT_LOG: logPath, AEGIS_HMAC_SECRET: SECRET };
  try {
    const stdout = execFileSync("node", [BIN, ...args], { env, encoding: "utf8" });
    return { code: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status?: number; stdout?: Buffer | string; stderr?: Buffer | string };
    return {
      code: e.status ?? 1,
      stdout: e.stdout?.toString() ?? "",
      stderr: e.stderr?.toString() ?? "",
    };
  }
}

describe("aegis CLI: verify-chain + replay", () => {
  let dir: string;
  let logPath: string;

  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "ignore" });
  }, 120000);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-cli-"));
    logPath = join(dir, "audit-log.jsonl");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function appendFixture(event: EventType, executionId: string, fields: Record<string, unknown>): void {
    new AuditLog(logPath, SECRET).append(event, executionId, fields);
  }

  function seedChain(): void {
    appendFixture("PLAN_CREATED", "c1", { goal: "g", nodes: ["n1", "n2"] });
    appendFixture("NODE_STARTED", "c1", { node_id: "n1" });
    appendFixture("NODE_COMPLETED", "c1", { node_id: "n1", tokens_used: 100 });
  }

  it("verify-chain reports valid on an intact log (exit 0)", () => {
    seedChain();
    const r = runCli(["verify-chain"], logPath);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ valid: true });
  });

  it("verify-chain detects tampering and exits 1", () => {
    seedChain();
    const lines = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
    lines[2] = lines[2]!.replace('"tokens_used":100', '"tokens_used":999');
    writeFileSync(logPath, lines.join("\n") + "\n", "utf8");

    const r = runCli(["verify-chain"], logPath);
    expect(r.code).toBe(1);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.valid).toBe(false);
    expect(parsed.brokenAt).toBe(3);
  });

  it("replay reconstructs a snapshot with parallel groups", () => {
    seedChain();
    appendFixture("NODE_COMPLETED", "c1", { node_id: "n2", tokens_used: 50 });

    const r = runCli(["replay", "c1"], logPath);
    expect(r.code).toBe(0);
    const snap = JSON.parse(r.stdout);
    expect(snap.execution_id).toBe("c1");
    expect(snap.total_tokens).toBe(150);
    expect(Array.isArray(snap.parallel_groups)).toBe(true);
    expect(typeof snap.parallel_summary).toBe("string");
    expect(snap.node_states.map((n: { node_id: string }) => n.node_id).sort()).toEqual(["n1", "n2"]);
  });
});

describe("aegis CLI: policy-eval", () => {
  let dir: string;
  let logPath: string;
  let planPath: string;

  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "ignore" });
  }, 120000);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-cli-policy-"));
    logPath = join(dir, "audit-log.jsonl");
    planPath = join(dir, "plan.yml");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function writePlan(plan: unknown): void {
    writeFileSync(planPath, JSON.stringify(plan), "utf8");
  }

  it("prints a permissive evaluation for an L1/L2 plan without persisting execution authority", () => {
    writePlan({
      goal: "fix a typo",
      risk_level: "L2",
      nodes: [
        { id: "n1", name: "research", description: "look at the file", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100, required_capabilities: ["fileRead"] },
        { id: "n2", name: "implement", description: "fix it", type: "implement", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 100, required_capabilities: ["fileRead", "fileWrite"] },
      ],
    });

    const r = runCli(["policy-eval", planPath], logPath);
    expect(r.code).toBe(0);
    const decision = JSON.parse(r.stdout);
    expect(decision.auto_execute).toBe(true);
    expect(decision.require_execution_approval).toBe(false);
    expect(decision.nodes).toHaveLength(2);

    expect(existsSync(logPath)).toBe(false);
    expect(existsSync(join(dir, "decisions"))).toBe(false);
  });

  it("locks down an L4 node: autoExecute false, requireHumanApproval true, model opus", () => {
    writePlan({
      goal: "deploy to production",
      risk_level: "L4",
      nodes: [
        { id: "n1", name: "research", description: "plan the deploy", type: "research", depends_on: [], risk_level: "L2", estimated_tokens: 100, required_capabilities: ["fileRead"] },
        { id: "n2", name: "deploy", description: "deploy to prod with secrets", type: "deliver", depends_on: ["n1"], risk_level: "L4", estimated_tokens: 100, required_capabilities: ["fileRead"] },
      ],
    });

    const r = runCli(["policy-eval", planPath], logPath);
    expect(r.code).toBe(0);
    const decision = JSON.parse(r.stdout);
    expect(decision.require_execution_approval).toBe(true);

    const n2 = decision.nodes.find((n: { node_id: string }) => n.node_id === "n2");
    expect(n2.require_human_approval).toBe(true);
    expect(n2.model).toBe("opus");
    expect(decision.decision.autoExecute).toBe(false);
  });

  it("fails with a clear error on an invalid DAG", () => {
    writePlan({ goal: "bad plan", risk_level: "L2", nodes: [{ id: "n1", name: "x", description: "x", type: "research", depends_on: ["ghost"], risk_level: "L1", estimated_tokens: 1 }] });
    const r = runCli(["policy-eval", planPath], logPath);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/invalid DAG/);
  });
});

describe("aegis CLI: quality-score verification truthfulness", () => {
  let dir: string;
  let logPath: string;

  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "ignore" });
  }, 120000);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-cli-quality-"));
    logPath = join(dir, "audit-log.jsonl");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function append(executionId: string, fields: Record<string, unknown>): void {
    const { event, ...auditFields } = fields;
    if (typeof event !== "string") throw new Error("fixture event is required");
    new AuditLog(logPath, SECRET).append(event as EventType, executionId, auditFields);
  }

  it.each([
    ["VERIFIED", "verified_pass", "AUDIT_PASS"],
    ["UNVERIFIED", "verified_fail", "AUDIT_FAIL"],
    ["UNVERIFIED", "reviewer_credential_absent", "AUDIT_UNVERIFIED"],
    ["SKIPPED", "policy_layer2_not_required", "AUDIT_SKIPPED"],
    ["UNKNOWN_LEGACY", "legacy_no_evidence", "AUDIT_PASS"],
  ] as const)("serializes %s state and reason from QualityScore", (state, reason, eventName) => {
    const executionId = `exec_cli_${state.toLowerCase()}`;
    append(executionId, { event: "PLAN_CREATED", goal: "quality fixture", risk_level: "L2", node_count: 1, nodes: ["n1"] });
    // CVC-1: the planned task's own lifecycle evidence — a planned task that
    // never completed cannot carry any of these verdicts.
    append(executionId, { event: "NODE_STARTED", node_id: "n1" });
    append(executionId, { event: "NODE_COMPLETED", node_id: "n1" });
    append(executionId, { event: "AUDIT_PASS", node_id: "n1", audit_layer: "static" });
    append(executionId, {
      event: eventName,
      node_id: "n1",
      audit_layer: "llm_judge",
      ...(state === "UNKNOWN_LEGACY"
        ? { reviewer_model: "legacy-reviewer" }
        : {
            verification_state: state,
            reason_code: reason,
            required_layers: ["static", "llm_judge"],
            layers_run: ["static", "llm_judge"],
          }),
    });
    append(executionId, { event: "EXECUTION_COMPLETED", nodes_completed: 1, nodes_failed: 0 });

    const result = runCli(["quality-score", executionId], logPath);
    expect(result.code).toBe(0);
    const json = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(json.verification_state).toBe(state);
    expect(json.reason_code).toBe(reason);
    expect(typeof json.score).toBe("number");
    expect(typeof json.badge).toBe("string");
    if (state === "UNVERIFIED") expect(json.badge).not.toBe("Platinum");
  });
});
