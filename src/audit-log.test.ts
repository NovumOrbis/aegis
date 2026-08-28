import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, rmSync, readFileSync, writeFileSync, statSync, mkdtempSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AuditIntegrityError, AuditLog, newExecutionId } from "../src/audit-log.js";
import { runStaticAudit } from "../src/static-audit.js";

// ─── AuditLog tests ───────────────────────────────────────

describe("AuditLog", () => {
  const TEST_LOG = ".aegis/test-audit.jsonl";

  beforeEach(() => {
    if (existsSync(TEST_LOG)) rmSync(TEST_LOG);
  });

  afterEach(() => {
    if (existsSync(TEST_LOG)) rmSync(TEST_LOG);
  });

  it("creates log file on first append", () => {
    const log = new AuditLog(TEST_LOG);
    const id = newExecutionId();
    log.append("PLAN_CREATED", id, { goal: "test goal" });
    expect(existsSync(TEST_LOG)).toBe(true);
  });

  it("refuses a planted symlink log leaf before victim mutation", () => {
    const dir = mkdtempSync(join(tmpdir(), "aegis-audit-symlink-"));
    try {
      const victim = join(dir, "victim.txt");
      const planted = join(dir, "audit.jsonl");
      writeFileSync(victim, "ORIGINAL", "utf8");
      symlinkSync(victim, planted);
      expect(() => new AuditLog(planted, "audit-symlink-secret"))
        .toThrow(/symlink|identity|authority/i);
      expect(readFileSync(victim, "utf8")).toBe("ORIGINAL");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("appends entries as valid JSONL", () => {
    const log = new AuditLog(TEST_LOG);
    const id = newExecutionId();
    log.append("PLAN_CREATED", id, { goal: "test" });
    log.append("NODE_STARTED", id, { node_id: "n1" });

    const lines = readFileSync(TEST_LOG, "utf8").split("\n").filter(Boolean);
    expect(lines).toHaveLength(2);
    const parsed = lines.map((l) => JSON.parse(l));
    expect(parsed[0].event).toBe("PLAN_CREATED");
    expect(parsed[1].event).toBe("NODE_STARTED");
  });

  it("assigns monotonically increasing seq numbers", () => {
    const log = new AuditLog(TEST_LOG);
    const id = newExecutionId();
    log.append("PLAN_CREATED", id, {});
    log.append("NODE_STARTED", id, {});
    log.append("NODE_COMPLETED", id, {});

    const events = log.read();
    expect(events[0]!.seq).toBe(1);
    expect(events[1]!.seq).toBe(2);
    expect(events[2]!.seq).toBe(3);
  });

  it("never overwrites — always appends", () => {
    const log = new AuditLog(TEST_LOG);
    const id = newExecutionId();
    log.append("PLAN_CREATED", id, { goal: "first" });

    // Create second instance pointing to same file
    const log2 = new AuditLog(TEST_LOG);
    log2.append("PLAN_CREATED", id, { goal: "second" });

    const events = log.read();
    expect(events).toHaveLength(2);
    expect(events[0]!.seq).toBe(1);
    expect(events[1]!.seq).toBe(2);
  });

  it("filters by execution_id", () => {
    const log = new AuditLog(TEST_LOG);
    const id1 = newExecutionId();
    const id2 = newExecutionId();
    log.append("PLAN_CREATED", id1, { goal: "first task" });
    log.append("PLAN_CREATED", id2, { goal: "second task" });
    log.append("NODE_STARTED", id1, { node_id: "n1" });

    const events = log.read(id1);
    expect(events).toHaveLength(2);
    expect(events.every((e) => e.execution_id === id1)).toBe(true);
  });

  it("lists distinct execution IDs", () => {
    const log = new AuditLog(TEST_LOG);
    const id1 = newExecutionId();
    const id2 = newExecutionId();
    log.append("PLAN_CREATED", id1, {});
    log.append("PLAN_CREATED", id2, {});
    log.append("NODE_STARTED", id1, {});

    const ids = log.listExecutions();
    expect(ids).toHaveLength(2);
    expect(ids).toContain(id1);
    expect(ids).toContain(id2);
  });

  it("verify() returns valid=true on an intact chain", () => {
    const log = new AuditLog(TEST_LOG);
    const id = newExecutionId();
    log.append("PLAN_CREATED", id, {});
    expect(log.verify().valid).toBe(true);
  });

  it("verify() detects a tampered entry", () => {
    const log = new AuditLog(TEST_LOG, "explicit-secret");
    const id = newExecutionId();
    log.append("PLAN_CREATED", id, { goal: "original" });
    log.append("NODE_STARTED", id, { node_id: "n1" });

    // Tamper: rewrite the goal in the first line, keep its (now-stale) hmac.
    const lines = readFileSync(TEST_LOG, "utf8").split("\n").filter(Boolean);
    const tampered = JSON.parse(lines[0]!);
    tampered.goal = "forged";
    writeFileSync(TEST_LOG, [JSON.stringify(tampered), lines[1]].join("\n") + "\n");

    const verifier = new AuditLog(TEST_LOG, "explicit-secret");
    const result = verifier.verify();
    expect(result.valid).toBe(false);
    expect(result.brokenAt).toBe(1);
  });

  it("HMAC-covers additive invocation provenance on audit events", () => {
    const log = new AuditLog(TEST_LOG, "explicit-secret");
    const id = newExecutionId();
    log.append("AUDIT_PASS", id, {
      node_id: "n1",
      audit_layer: "llm_judge",
      verification_state: "VERIFIED",
      invocation_provenance: {
        role: "audit_judge",
        invocation_authority_id: "ia_test",
        model_id_bound: "claude-sonnet-4-6",
        invocation_call_id: "inv_test",
      },
    });

    const line = JSON.parse(readFileSync(TEST_LOG, "utf8").split("\n")[0]!) as Record<string, unknown>;
    (line.invocation_provenance as Record<string, unknown>).model_id_bound = "forged-model";
    writeFileSync(TEST_LOG, JSON.stringify(line) + "\n");

    expect(new AuditLog(TEST_LOG, "explicit-secret").verify().valid).toBe(false);
  });

  // ─── C1: trusted fields cannot be overridden by caller-supplied fields ──

  it("does not let forged fields override seq/ts/event/execution_id", () => {
    const log = new AuditLog(TEST_LOG);
    const id = newExecutionId();
    log.append("PLAN_CREATED", id, {
      seq: 999,
      ts: "1970-01-01T00:00:00.000Z",
      event: "ABORTED",
      execution_id: "forged",
      goal: "real goal",
    });

    const [entry] = log.read();
    expect(entry!.seq).toBe(1);
    expect(entry!.event).toBe("PLAN_CREATED");
    expect(entry!.execution_id).toBe(id);
    expect(entry!.ts).not.toBe("1970-01-01T00:00:00.000Z");
    expect(entry!.goal).toBe("real goal");
    expect(log.verify().valid).toBe(true);
  });

  // ─── H1: stableStringify handles undefined and Date consistently ──────

  it("produces a verifiable HMAC for entries containing undefined fields and a Date", () => {
    const log = new AuditLog(TEST_LOG);
    const id = newExecutionId();
    log.append("NODE_COMPLETED", id, {
      node_id: "n1",
      output_preview: "ok",
      reason: undefined,
      finishedAt: new Date("2026-01-01T00:00:00.000Z"),
    });

    expect(log.verify().valid).toBe(true);

    // Re-opening a fresh AuditLog instance against the same file must also verify —
    // proves the HMAC is reproducible, not just self-consistent within one process.
    const reopened = new AuditLog(TEST_LOG);
    expect(reopened.verify().valid).toBe(true);
  });

  it("retains valid semantics for a complete JSON object without a final newline", () => {
    const log = new AuditLog(TEST_LOG, "explicit-secret");
    const id = newExecutionId();
    log.append("PLAN_CREATED", id, { goal: "complete" });
    writeFileSync(TEST_LOG, readFileSync(TEST_LOG, "utf8").replace(/\n$/, ""));

    expect(new AuditLog(TEST_LOG, "explicit-secret").verify()).toEqual({ valid: true });
    expect(new AuditLog(TEST_LOG, "explicit-secret").read()).toHaveLength(1);
    const next = new AuditLog(TEST_LOG, "explicit-secret").append("NODE_STARTED", id, { node_id: "n1" });
    expect(next.seq).toBe(2);
    expect(new AuditLog(TEST_LOG, "explicit-secret").verify()).toEqual({ valid: true });
  });

  // ─── C1: malformed lines never become authority ────────────────────────

  it("read() fails closed on a malformed line and returns no partial authority", () => {
    const log = new AuditLog(TEST_LOG);
    const id = newExecutionId();
    log.append("PLAN_CREATED", id, {});
    log.append("NODE_STARTED", id, { node_id: "n1" });

    const lines = readFileSync(TEST_LOG, "utf8").split("\n").filter(Boolean);
    writeFileSync(TEST_LOG, [lines[0], "{not valid json", lines[1]].join("\n") + "\n");

    expect(() => log.read()).toThrow(AuditIntegrityError);
    expect(() => log.read()).toThrow(/line 2|malformed JSON/);
  });

  it("read() fails closed on valid JSON with an invalid HMAC", () => {
    const log = new AuditLog(TEST_LOG, "explicit-secret");
    const id = newExecutionId();
    log.append("PLAN_CREATED", id, {});

    const entry = JSON.parse(readFileSync(TEST_LOG, "utf8").split("\n")[0]!) as Record<string, unknown>;
    entry.hmac = "0".repeat(64);
    writeFileSync(TEST_LOG, JSON.stringify(entry) + "\n");

    expect(() => log.read()).toThrow(AuditIntegrityError);
    expect(() => log.read()).toThrow(/HMAC mismatch/);
  });

  it("verify() reports malformed JSON as a broken chain instead of throwing", () => {
    const log = new AuditLog(TEST_LOG);
    const id = newExecutionId();
    log.append("PLAN_CREATED", id, {});

    const lines = readFileSync(TEST_LOG, "utf8").split("\n").filter(Boolean);
    writeFileSync(TEST_LOG, [lines[0], "{not valid json"].join("\n") + "\n");

    let result;
    expect(() => { result = log.verify(); }).not.toThrow();
    expect(result!.valid).toBe(false);
    expect(result!.brokenAt).toBe(2);
    expect(result!.reason).toBe("malformed JSON");
  });

  // ─── L2: stableStringify truncates instead of throwing past max depth ──

  it("appends an event with a very deeply nested field without throwing (fix L2)", () => {
    const log = new AuditLog(TEST_LOG);
    const id = newExecutionId();
    // Build a structure 20 levels deep — past the old depth-10 throw point.
    let nested: unknown = "bottom";
    for (let i = 0; i < 20; i++) nested = { child: nested };

    expect(() => log.append("SPEC_CONFIRMED", id, { spec: nested })).not.toThrow();
    expect(log.verify().valid).toBe(true);
  });

  it("a deeply nested payload still produces a stable, reproducible HMAC (fix L2)", () => {
    const log = new AuditLog(TEST_LOG);
    const id = newExecutionId();
    let nested: unknown = { leaf: true };
    for (let i = 0; i < 20; i++) nested = { child: nested };
    log.append("SPEC_CONFIRMED", id, { spec: nested });

    // Re-opening a fresh instance against the same file must also verify —
    // proves the truncation is deterministic, not order/run dependent.
    const reopened = new AuditLog(TEST_LOG);
    expect(reopened.verify().valid).toBe(true);
  });

  // ─── L3: read() surfaces malformed-line warnings, not just stderr ──────

  it("readWithWarnings() reports one warning per malformed line, with a content preview (fix L3)", () => {
    const log = new AuditLog(TEST_LOG);
    const id = newExecutionId();
    log.append("PLAN_CREATED", id, {});
    log.append("NODE_STARTED", id, { node_id: "n1" });

    const lines = readFileSync(TEST_LOG, "utf8").split("\n").filter(Boolean);
    writeFileSync(TEST_LOG, [lines[0], "{not valid json", lines[1]].join("\n") + "\n");

    const result = log.readWithWarnings();
    expect(result.trusted).toBe(false);
    expect(result.events).toHaveLength(2);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("line 2");
    expect(result.warnings[0]).toContain("{not valid json");
  });

  it("readWithWarnings() returns no warnings when every line parses cleanly (fix L3)", () => {
    const log = new AuditLog(TEST_LOG);
    const id = newExecutionId();
    log.append("PLAN_CREATED", id, {});

    const result = log.readWithWarnings();
    expect(result.events).toHaveLength(1);
    expect(result.warnings).toEqual([]);
  });
});

// ─── SEC-1: HMAC keyfile (no hardcoded fallback) ──────────────

describe("AuditLog HMAC keyfile", () => {
  const KEY_LOG = ".aegis/test-keyfile-audit.jsonl";
  const KEY_PATH = ".aegis/keyfile";

  beforeEach(() => {
    if (existsSync(KEY_LOG)) rmSync(KEY_LOG);
    if (existsSync(KEY_PATH)) rmSync(KEY_PATH);
  });
  afterEach(() => {
    if (existsSync(KEY_LOG)) rmSync(KEY_LOG);
    if (existsSync(KEY_PATH)) rmSync(KEY_PATH);
  });

  it("creates a random keyfile on first run when no secret is supplied", () => {
    delete process.env.AEGIS_HMAC_SECRET;
    const log = new AuditLog(KEY_LOG);
    log.append("PLAN_CREATED", newExecutionId(), {});
    expect(existsSync(KEY_PATH)).toBe(true);
    const secret = readFileSync(KEY_PATH, "utf8").trim();
    expect(secret).toMatch(/^[0-9a-f]{64}$/); // 32 random bytes hex
  });

  it("writes the keyfile with 0600 permissions", () => {
    delete process.env.AEGIS_HMAC_SECRET;
    new AuditLog(KEY_LOG);
    const mode = statSync(KEY_PATH).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it("rejects a planted keyfile symlink without changing victim bytes or mode", () => {
    delete process.env.AEGIS_HMAC_SECRET;
    const dir = mkdtempSync(join(tmpdir(), "aegis-keyfile-symlink-"));
    try {
      const runtime = join(dir, "runtime");
      const victim = join(dir, "victim.txt");
      mkdirSync(runtime);
      writeFileSync(victim, "DO-NOT-CHANGE", { mode: 0o640 });
      const beforeMode = statSync(victim).mode & 0o777;
      symlinkSync(victim, join(runtime, "keyfile"));
      expect(() => new AuditLog(join(runtime, "audit.jsonl")))
        .toThrow(/symlink|regular|persisted|authority/i);
      expect(readFileSync(victim, "utf8")).toBe("DO-NOT-CHANGE");
      expect(statSync(victim).mode & 0o777).toBe(beforeMode);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a symlinked audit-directory ancestor before creating key or log", () => {
    delete process.env.AEGIS_HMAC_SECRET;
    const dir = mkdtempSync(join(tmpdir(), "aegis-audit-parent-symlink-"));
    try {
      const outside = join(dir, "outside");
      const linked = join(dir, "linked");
      mkdirSync(outside);
      symlinkSync(outside, linked);
      expect(() => new AuditLog(join(linked, "nested", "audit.jsonl")))
        .toThrow(/symlink|authority|anchor/i);
      expect(existsSync(join(outside, "nested"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never signs with a hardcoded constant — two dirs get different secrets", () => {
    delete process.env.AEGIS_HMAC_SECRET;
    new AuditLog(KEY_LOG);
    const secretA = readFileSync(KEY_PATH, "utf8").trim();

    // A different runtime dir gets an independent keyfile.
    const altLog = ".aegis-alt/test-audit.jsonl";
    const altKey = ".aegis-alt/keyfile";
    if (existsSync(".aegis-alt")) rmSync(".aegis-alt", { recursive: true });
    new AuditLog(altLog);
    const secretB = readFileSync(altKey, "utf8").trim();
    expect(secretA).not.toBe(secretB);
    rmSync(".aegis-alt", { recursive: true });
  });

  it("reuses an existing keyfile across instances (chain stays verifiable)", () => {
    delete process.env.AEGIS_HMAC_SECRET;
    const log1 = new AuditLog(KEY_LOG);
    const id = newExecutionId();
    log1.append("PLAN_CREATED", id, {});
    const log2 = new AuditLog(KEY_LOG);
    log2.append("NODE_STARTED", id, { node_id: "n1" });
    expect(log2.verify().valid).toBe(true);
  });

  it("prefers AEGIS_HMAC_SECRET env var over the keyfile", () => {
    process.env.AEGIS_HMAC_SECRET = "env-secret-value";
    const log = new AuditLog(KEY_LOG);
    log.append("PLAN_CREATED", newExecutionId(), {});
    // No keyfile should be created when the env var supplies the secret.
    expect(existsSync(KEY_PATH)).toBe(false);
    delete process.env.AEGIS_HMAC_SECRET;
  });

  it("newExecutionId generates unique IDs", () => {
    const ids = new Set(Array.from({ length: 100 }, () => newExecutionId()));
    expect(ids.size).toBe(100);
  });

  it("execution_id starts with exec_", () => {
    expect(newExecutionId().startsWith("exec_")).toBe(true);
  });
});

// ─── POLICY_DECISION event type (v3.0.0 PolicyGate) ────────

describe("AuditLog — POLICY_DECISION event", () => {
  const TEST_LOG = ".aegis/test-audit-policy.jsonl";

  beforeEach(() => {
    if (existsSync(TEST_LOG)) rmSync(TEST_LOG);
  });

  afterEach(() => {
    if (existsSync(TEST_LOG)) rmSync(TEST_LOG);
  });

  it("appends and reads back a POLICY_DECISION event", () => {
    const log = new AuditLog(TEST_LOG);
    const id = newExecutionId();
    log.append("POLICY_DECISION", id, {
      risk_level: "L4",
      auto_execute: false,
      max_concurrency: 1,
      require_execution_approval: true,
    });

    const [entry] = log.read(id);
    expect(entry!.event).toBe("POLICY_DECISION");
    expect(entry!.max_concurrency).toBe(1);
  });

  it("verifies in the HMAC chain alongside other event types", () => {
    const log = new AuditLog(TEST_LOG);
    const id = newExecutionId();
    log.append("PLAN_CREATED", id, { goal: "test" });
    log.append("POLICY_DECISION", id, { risk_level: "L2", auto_execute: true, max_concurrency: 3 });
    log.append("NODE_STARTED", id, { node_id: "n1" });

    expect(log.verify().valid).toBe(true);
  });
});

// ─── v3.2 multi-agent event types ─────────────────────────

describe("AuditLog — v3.2 multi-agent events", () => {
  const TEST_LOG = ".aegis/test-audit-multiagent.jsonl";

  beforeEach(() => { if (existsSync(TEST_LOG)) rmSync(TEST_LOG); });
  afterEach(() => { if (existsSync(TEST_LOG)) rmSync(TEST_LOG); });

  it("appends and reads back a NODE_ROUND_STARTED event", () => {
    const log = new AuditLog(TEST_LOG);
    const id = newExecutionId();
    log.append("NODE_ROUND_STARTED", id, { node_id: "n3", round: 2, total_rounds: 3, role: "critic" });
    const [entry] = log.read(id);
    expect(entry!.event).toBe("NODE_ROUND_STARTED");
    expect(entry!.round).toBe(2);
    expect(entry!.role).toBe("critic");
  });

  it("appends and reads back a NODE_ROUND_COMPLETED event", () => {
    const log = new AuditLog(TEST_LOG);
    const id = newExecutionId();
    log.append("NODE_ROUND_COMPLETED", id, { node_id: "n3", round: 1, output_size: 512, tokens_used: 128 });
    const [entry] = log.read(id);
    expect(entry!.event).toBe("NODE_ROUND_COMPLETED");
    expect(entry!.output_size).toBe(512);
    expect(entry!.tokens_used).toBe(128);
  });

  it("appends and reads back a NODE_RETRY event", () => {
    const log = new AuditLog(TEST_LOG);
    const id = newExecutionId();
    log.append("NODE_RETRY", id, { node_id: "n2", attempt: 1, max_attempts: 2, reason: "judge failed", previous_score: 55 });
    const [entry] = log.read(id);
    expect(entry!.event).toBe("NODE_RETRY");
    expect(entry!.attempt).toBe(1);
    expect(entry!.max_attempts).toBe(2);
    expect(entry!.previous_score).toBe(55);
  });

  it("appends and reads back a BUDGET_EXCEEDED event", () => {
    const log = new AuditLog(TEST_LOG);
    const id = newExecutionId();
    log.append("BUDGET_EXCEEDED", id, {
      node_id: "n5", budget_tokens: 1000, used_tokens: 1200,
      completed_rounds: 2, planned_rounds: 4, action: "merge_and_continue",
    });
    const [entry] = log.read(id);
    expect(entry!.event).toBe("BUDGET_EXCEEDED");
    expect(entry!.used_tokens).toBe(1200);
    expect(entry!.action).toBe("merge_and_continue");
  });

  it("keeps the HMAC chain valid across all four new event types", () => {
    const log = new AuditLog(TEST_LOG);
    const id = newExecutionId();
    log.append("NODE_ROUND_STARTED", id, { node_id: "n1", round: 1, total_rounds: 2, role: "drafter" });
    log.append("NODE_ROUND_COMPLETED", id, { node_id: "n1", round: 1, output_size: 80, tokens_used: 20 });
    log.append("BUDGET_EXCEEDED", id, { node_id: "n1", budget_tokens: 100, used_tokens: 120, completed_rounds: 1, planned_rounds: 2, action: "merge_and_continue" });
    log.append("NODE_RETRY", id, { node_id: "n1", attempt: 1, max_attempts: 2, reason: "x" });
    expect(log.verify().valid).toBe(true);
  });
});

// ─── v3.2.x checkpoint & resume events (design §14) ───────

describe("AuditLog — checkpoint & resume events", () => {
  const TEST_LOG = ".aegis/test-audit-checkpoint.jsonl";

  beforeEach(() => { if (existsSync(TEST_LOG)) rmSync(TEST_LOG); });
  afterEach(() => { if (existsSync(TEST_LOG)) rmSync(TEST_LOG); });

  it("appends and reads back a CHECKPOINT_SAVED event", () => {
    const log = new AuditLog(TEST_LOG);
    const id = newExecutionId();
    log.append("CHECKPOINT_SAVED", id, {
      node_id: "n4", execution_id: id, reason: "budget_exhausted",
      completed_rounds: 1, pending_rounds: 2,
      checkpoint_path: ".aegis/checkpoints/" + id + "/n4.json",
    });
    const [entry] = log.read(id);
    expect(entry!.event).toBe("CHECKPOINT_SAVED");
    expect(entry!.reason).toBe("budget_exhausted");
    expect(entry!.completed_rounds).toBe(1);
    expect(entry!.pending_rounds).toBe(2);
  });

  it("appends and reads back a CHECKPOINT_RESUMED event", () => {
    const log = new AuditLog(TEST_LOG);
    const id = newExecutionId();
    log.append("CHECKPOINT_RESUMED", id, {
      node_id: "n4", execution_id: id, resumed_from_round: 2,
      previous_tokens_used: 500, additional_budget: 1000,
    });
    const [entry] = log.read(id);
    expect(entry!.event).toBe("CHECKPOINT_RESUMED");
    expect(entry!.resumed_from_round).toBe(2);
    expect(entry!.additional_budget).toBe(1000);
  });

  it("keeps the HMAC chain valid across both checkpoint event types", () => {
    const log = new AuditLog(TEST_LOG);
    const id = newExecutionId();
    log.append("CHECKPOINT_SAVED", id, {
      node_id: "n1", execution_id: id, reason: "budget_exhausted",
      completed_rounds: 1, pending_rounds: 1, checkpoint_path: "x",
    });
    log.append("CHECKPOINT_RESUMED", id, {
      node_id: "n1", execution_id: id, resumed_from_round: 2,
      previous_tokens_used: 500, additional_budget: 500,
    });
    expect(log.verify().valid).toBe(true);
  });
});

// ─── SplitPattern learning events (design §13) ────────────

describe("AuditLog — SPLIT_PATTERN_SAVED event", () => {
  const TEST_LOG = ".aegis/test-audit-split-pattern.jsonl";

  beforeEach(() => { if (existsSync(TEST_LOG)) rmSync(TEST_LOG); });
  afterEach(() => { if (existsSync(TEST_LOG)) rmSync(TEST_LOG); });

  it("appends and reads back a SPLIT_PATTERN_SAVED event", () => {
    const log = new AuditLog(TEST_LOG);
    const id = newExecutionId();
    log.append("SPLIT_PATTERN_SAVED", id, {
      pattern_id: "split_abc123", alignment_score: 94, quality_score: 88,
      task_type: "implement", sub_agent_count: 3, execution_id: id,
    });
    const [entry] = log.read(id);
    expect(entry!.event).toBe("SPLIT_PATTERN_SAVED");
    expect(entry!.pattern_id).toBe("split_abc123");
    expect(entry!.alignment_score).toBe(94);
    expect(entry!.quality_score).toBe(88);
    expect(log.verify().valid).toBe(true);
  });
});

describe("AuditLog — v4.2 cost accounting events (§C)", () => {
  const TEST_LOG = ".aegis/test-audit-cost.jsonl";

  beforeEach(() => { if (existsSync(TEST_LOG)) rmSync(TEST_LOG); });
  afterEach(() => { if (existsSync(TEST_LOG)) rmSync(TEST_LOG); });

  it("round-trips all NodeCompletedFields through NODE_COMPLETED", () => {
    const log = new AuditLog(TEST_LOG);
    const id = newExecutionId();
    log.append("NODE_COMPLETED", id, {
      node_id: "n1", node_name: "Implement API", status: "completed",
      tokens_used: 20000, input_tokens: 12000, output_tokens: 8000,
      tokens_estimated: false, model: "claude-haiku-4-5-20251001",
      cost_usd: 0.052, duration_seconds: 12, output_preview: "done",
    });
    const [entry] = log.read(id);
    expect(entry!.node_id).toBe("n1");
    expect(entry!.input_tokens).toBe(12000);
    expect(entry!.output_tokens).toBe(8000);
    expect(entry!.tokens_estimated).toBe(false);
    expect(entry!.model).toBe("claude-haiku-4-5-20251001");
    expect(entry!.cost_usd).toBeCloseTo(0.052, 6);
    expect(entry!.status).toBe("completed");
  });

  it("appends and reads back a COST_SUMMARY event", () => {
    const log = new AuditLog(TEST_LOG);
    const id = newExecutionId();
    log.append("COST_SUMMARY", id, {
      execution_id: id, total_input_tokens: 26300, total_output_tokens: 65300,
      total_cost_usd: 2.17, estimated_fraction: 0,
      by_model: { "claude-opus-4-8": { tokens: 32400, cost: 1.95, node_count: 1 } },
      by_harness: { claude: { tokens: 91600, cost: 2.17, node_count: 2 } },
    });
    const [entry] = log.read(id);
    expect(entry!.event).toBe("COST_SUMMARY");
    expect(entry!.total_cost_usd).toBeCloseTo(2.17, 6);
    expect(entry!.estimated_fraction).toBe(0);
    expect(log.verify().valid).toBe(true);
  });

  it("preserves the by_model breakdown structure through round-trip", () => {
    const log = new AuditLog(TEST_LOG);
    const id = newExecutionId();
    log.append("COST_SUMMARY", id, {
      execution_id: id, total_input_tokens: 1000, total_output_tokens: 2000,
      total_cost_usd: 0.5, estimated_fraction: 0.5,
      by_model: {
        opus: { tokens: 1500, cost: 0.4, node_count: 1 },
        haiku: { tokens: 1500, cost: 0.1, node_count: 1 },
      },
      by_harness: { claude: { tokens: 3000, cost: 0.5, node_count: 2 } },
    });
    const [entry] = log.read(id);
    const byModel = entry!.by_model as Record<string, { tokens: number; cost: number; node_count: number }>;
    expect(byModel.opus!.tokens).toBe(1500);
    expect(byModel.opus!.node_count).toBe(1);
    expect(byModel.haiku!.cost).toBeCloseTo(0.1, 6);
  });

  it("keeps the HMAC chain intact across NODE_COMPLETED and COST_SUMMARY", () => {
    const log = new AuditLog(TEST_LOG);
    const id = newExecutionId();
    log.append("NODE_COMPLETED", id, {
      node_id: "n1", node_name: "n", status: "completed", tokens_used: 100,
      input_tokens: 60, output_tokens: 40, tokens_estimated: false,
      model: "claude-haiku-4-5-20251001", cost_usd: 0.001,
    });
    log.append("COST_SUMMARY", id, {
      execution_id: id, total_input_tokens: 60, total_output_tokens: 40,
      total_cost_usd: 0.001, estimated_fraction: 0,
      by_model: {}, by_harness: {},
    });
    expect(log.verify().valid).toBe(true);
  });
});

// ─── Static Audit tests ───────────────────────────────────

describe("runStaticAudit", () => {
  const hasId = (ids: string[], id: string) =>
    ids.some((s) => s.includes(id));

  it("fails empty output", () => {
    const r = runStaticAudit("", "research");
    expect(r.passed).toBe(false);
    expect(hasId(r.checks_failed, "non_empty")).toBe(true);
  });

  it("fails output under 50 chars", () => {
    const r = runStaticAudit("short", "research");
    expect(r.passed).toBe(false);
    expect(hasId(r.checks_failed, "min_length")).toBe(true);
  });

  it("fails output containing raw Error:", () => {
    const r = runStaticAudit(
      "Error: Something went wrong in the process",
      "research"
    );
    expect(r.passed).toBe(false);
    expect(hasId(r.checks_failed, "no_errors")).toBe(true);
  });

  it("passes clean research output", () => {
    const r = runStaticAudit(
      "I researched the topic and found several important considerations that should be addressed.",
      "research"
    );
    expect(r.passed).toBe(true);
    expect(r.checks_failed).toHaveLength(0);
  });

  it("fails implement output with no file reference", () => {
    const r = runStaticAudit(
      "I made the changes you requested and everything should be working now.",
      "implement"
    );
    expect(r.passed).toBe(false);
    expect(hasId(r.checks_failed, "mentions_file")).toBe(true);
  });

  it("passes implement output with file reference", () => {
    const r = runStaticAudit(
      "Updated auth.ts to use JWT tokens. Also modified config.json and added tests.",
      "implement"
    );
    expect(r.passed).toBe(true);
  });

  it("fails test output with no pass/fail indication", () => {
    const r = runStaticAudit(
      "I ran the tests and everything seemed to work correctly based on my analysis.",
      "test"
    );
    expect(r.passed).toBe(false);
    expect(hasId(r.checks_failed, "has_result")).toBe(true);
  });

  it("passes test output with pass indication", () => {
    const r = runStaticAudit(
      "Test suite completed: 42 tests passed successfully, 0 failed.",
      "test"
    );
    expect(r.passed).toBe(true);
  });

  it("passes test output with fail indication (failure is still a valid result)", () => {
    const r = runStaticAudit(
      "3 tests failed: test_auth, test_login, test_session",
      "test"
    );
    expect(r.passed).toBe(true);
  });

  it("passes review output with findings", () => {
    const r = runStaticAudit(
      "Found 2 security issues: SQL injection in query builder and XSS in input handler.",
      "review"
    );
    expect(r.passed).toBe(true);
  });

  it("passes review output with explicit all-clear", () => {
    const r = runStaticAudit(
      "Looks good to me. No issues found in the reviewed code. LGTM.",
      "review"
    );
    expect(r.passed).toBe(true);
  });
});

// ─── v4.4 AUTONOMY_DECISION event ─────────────────────────

describe("AuditLog — AUTONOMY_DECISION", () => {
  const LOG = ".aegis/test-autonomy-audit.jsonl";
  beforeEach(() => { if (existsSync(LOG)) rmSync(LOG); });
  afterEach(() => { if (existsSync(LOG)) rmSync(LOG); });

  it("round-trips an AUTONOMY_DECISION pause with node_id/level/paused/reason", () => {
    const log = new AuditLog(LOG);
    const id = newExecutionId();
    log.append("AUTONOMY_DECISION", id, {
      node_id: "n1", level: "guarded", paused: true, reason: "guarded: L3",
    });
    const events = log.read(id);
    expect(events).toHaveLength(1);
    expect(events[0]!.event).toBe("AUTONOMY_DECISION");
    expect(events[0]!.node_id).toBe("n1");
    expect(events[0]!.level).toBe("guarded");
    expect(events[0]!.paused).toBe(true);
    expect(events[0]!.reason).toBe("guarded: L3");
  });

  it("captures a proceed decision (paused:false) — every decision is logged, not just pauses", () => {
    const log = new AuditLog(LOG);
    const id = newExecutionId();
    log.append("AUTONOMY_DECISION", id, {
      node_id: "n2", level: "full", paused: false, reason: "proceed",
    });
    const e = log.read(id)[0]!;
    expect(e.paused).toBe(false);
    expect(e.reason).toBe("proceed");
  });

  it("keeps the HMAC chain valid across AUTONOMY_DECISION entries", () => {
    const log = new AuditLog(LOG);
    const id = newExecutionId();
    log.append("PLAN_CREATED", id, { goal: "g" });
    log.append("AUTONOMY_DECISION", id, { node_id: "n1", level: "full", paused: true, reason: "hard_floor: production_deploy" });
    log.append("AUTONOMY_DECISION", id, { node_id: "n2", level: "full", paused: false, reason: "proceed" });
    expect(log.verify().valid).toBe(true);
  });
});
