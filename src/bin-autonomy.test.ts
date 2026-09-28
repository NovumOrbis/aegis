/**
 * CLI: `aegis schedule --autonomy` (planning-only snapshot), `aegis batch-approve`,
 * and `aegis autonomy-status`. Spawned against the compiled dist/, mirroring
 * bin-workspace.test.ts. AEGIS_ROOT isolates per-project storage.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { savePlanToYaml } from "./decomposer.js";
import type { DAGPlan } from "./decomposer.js";

const ROOT = process.cwd();
const BIN = join(ROOT, "bin", "aegis.js");
const SECRET = "cli-autonomy-test-secret";

interface CliResult { code: number; stdout: string; stderr: string }
function runCli(args: string[], env: Record<string, string>): CliResult {
  try {
    const stdout = execFileSync("node", [BIN, ...args], {
      env: { ...process.env, AEGIS_HMAC_SECRET: SECRET, AEGIS_AWAIT_STDIN: "0", ...env },
      encoding: "utf8",
    });
    return { code: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status?: number; stdout?: Buffer | string; stderr?: Buffer | string };
    return { code: e.status ?? 1, stdout: e.stdout?.toString() ?? "", stderr: e.stderr?.toString() ?? "" };
  }
}

function demoPlan(): DAGPlan {
  return {
    goal: "demo", risk_level: "L3",
    nodes: [
      { id: "n1", name: "Research", description: "read the code", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 1000, required_capabilities: ["fileRead"] },
      { id: "n2", name: "Build", description: "implement the feature", type: "implement", depends_on: ["n1"], risk_level: "L3", estimated_tokens: 2000, required_capabilities: ["fileRead", "fileWrite"] },
      { id: "n3", name: "Deploy", description: "deploy to production", type: "deliver", depends_on: ["n2"], risk_level: "L4", estimated_tokens: 1500, required_capabilities: ["fileRead"] },
    ],
  };
}

describe("aegis CLI: autonomy", () => {
  let dir: string;
  let logPath: string;
  let planPath: string;
  let env: Record<string, string>;

  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "ignore" });
  }, 120000);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-autonomy-root-"));
    logPath = join(dir, "audit-log.jsonl");
    planPath = join(dir, "plan.yml");
    savePlanToYaml(demoPlan(), planPath);
    env = { AEGIS_ROOT: dir, AEGIS_AUDIT_LOG: logPath };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function readLog(): Array<Record<string, unknown>> {
    if (!existsSync(logPath)) return [];
    return readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  }

  it("schedule computes waves and saves only the explicitly requested autonomy snapshot", () => {
    const r = runCli(["schedule", planPath, "--autonomy", "full"], env);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.autonomy.level).toBe("full");
    expect(parsed.planning_only).toBe(true);
    expect(parsed).not.toHaveProperty("decision_persisted");
    // It still computes waves (existing schedule behavior is preserved).
    expect(Array.isArray(parsed.execution_waves)).toBe(true);
    // Persisted snapshot is readable by autonomy-status.
    expect(existsSync(join(dir, "autonomy.json"))).toBe(true);
    expect(existsSync(join(dir, "audit-log.jsonl"))).toBe(false);
    expect(existsSync(join(dir, "decisions"))).toBe(false);
  });

  it("autonomy-status reflects the persisted level", () => {
    runCli(["schedule", planPath, "--autonomy", "manual"], env);
    const r = runCli(["autonomy-status", "exec_demo"], env);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).level).toBe("manual");
  });

  it("batch-approve without a decision lists pending + hard-floor nodes separately", () => {
    const r = runCli(["batch-approve", "exec_demo", "--plan", planPath, "--autonomy", "guarded"], env);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout);
    // n2 (L3 implement) is batchable; n3 (deploy to prod) is a hard floor, listed apart.
    expect(parsed.pending_nodes.map((n: { nodeId: string }) => n.nodeId)).toContain("n2");
    expect(parsed.hard_floor_nodes.map((n: { nodeId: string }) => n.nodeId)).toContain("n3");
    expect(parsed.pending_nodes.map((n: { nodeId: string }) => n.nodeId)).not.toContain("n3");
  });

  it("batch-approve --decision approve_all writes AUTONOMY_DECISION + BATCH_APPROVAL events", () => {
    const r = runCli(["batch-approve", "exec_demo", "--plan", planPath, "--autonomy", "guarded", "--decision", "approve_all"], env);
    expect(r.code).toBe(0);
    const events = readLog();
    expect(events.some((e) => e.event === "BATCH_APPROVAL")).toBe(true);
    expect(events.some((e) => e.event === "AUTONOMY_DECISION")).toBe(true);
    const batch = events.find((e) => e.event === "BATCH_APPROVAL")!;
    expect(batch.decision).toBe("approve_all");
    expect(batch.node_ids).toContain("n2");
    // Hard-floor n3 must NOT be in the batched node_ids.
    expect(batch.node_ids).not.toContain("n3");
  });

  it("batch-approve keeps the HMAC chain intact", () => {
    runCli(["batch-approve", "exec_demo", "--plan", planPath, "--autonomy", "guarded", "--decision", "approve_all"], env);
    const verify = runCli(["verify-chain"], env);
    expect(JSON.parse(verify.stdout).valid).toBe(true);
  });

  it("a category scope grant records a ledger entry covering same-type nodes", () => {
    const r = runCli(
      ["batch-approve", "exec_demo", "--plan", planPath, "--autonomy", "guarded", "--decision", "approve_all", "--scope-type", "implement", "--scope", "execution"],
      env
    );
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).scope_grant).toEqual({ nodeType: "implement", scope: "execution" });
    // The ledger persisted the grant.
    const ledger = JSON.parse(readFileSync(join(dir, "approvals", "exec_demo.ledger.json"), "utf8"));
    expect(ledger.approvals.some((a: { nodeType?: string; scope: string }) => a.nodeType === "implement" && a.scope === "execution")).toBe(true);
  });

  it("autonomy-status surfaces nodes still pending after a partial approval", () => {
    // Approve only n2 selectively; nothing else is auto, so pending should reflect state.
    runCli(["batch-approve", "exec_demo", "--plan", planPath, "--autonomy", "manual", "--decision", "approve_selective", "--select", "n1"], env);
    const r = runCli(["autonomy-status", "exec_demo"], env);
    const parsed = JSON.parse(r.stdout);
    // manual pauses everything; n1 was approved → not pending, n2 stays pending.
    const pendingIds = parsed.pending_approvals.map((p: { nodeId: string }) => p.nodeId);
    expect(pendingIds).toContain("n2");
    expect(pendingIds).not.toContain("n1");
  });
});
