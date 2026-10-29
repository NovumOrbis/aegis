/**
 * PolicyDecision fail-closed suite (Security work B).
 *
 * Governing requirement: a persisted decision that is present but stale,
 * partial, malformed or missing a node must NEVER grant broader authority than
 * a valid complete decision.
 *
 * Required scenarios covered here: fully covered node; node absent from an
 * otherwise valid decision; stale plan; stale execution; malformed decision;
 * capability escalation attempt; approval bypass attempt; decision store
 * absent or unreadable; concurrent replacement attempt.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, symlinkSync, mkdirSync, readdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { NodePolicy, PolicyDecision, ExecutableDecision } from "./policy-gate.js";
import {
  resolveNodePolicy,
  validateDecision,
  effectiveNodePolicy,
  filterToolsByResolution,
  denyAllPolicy,
  computeDecisionId,
  isWellFormedNodePolicy,
  grantsShell,
  CAPABILITY_GATED_TOOLS,
} from "./policy-decision-guard.js";
import {
  saveDecision,
  loadBoundDecision,
  decisionPath,
  computePlanHash,
} from "./decision-store.js";
import { PersistedStateContradictionError } from "./persisted-append.js";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";

/** C3: every executable decision must name an approved executor. Node's own
 * binary is a stable, real, absolute executable — no fixture file to manage. */
const APPROVED_EXECUTOR = resolveLocalExecutorIdentity({ command: process.execPath });

const EXEC = "exec_policyguard01";

function nodePolicy(id: string, over: Partial<NodePolicy> = {}): NodePolicy {
  return {
    nodeId: id,
    nodeType: "implement",
    effectiveRisk: "L2",
    allowFileWrite: true,
    allowShell: true,
    allowNetwork: true,
    allowGitOps: true,
    requireHumanApproval: false,
    modelTier: "sonnet",
    provenance: {},
    harness: "claude",
    provider: null,
    modelId: "claude-sonnet-4-6",
    ...over,
  };
}

function decision(over: Partial<ExecutableDecision> = {}): ExecutableDecision {
  return {
    executionId: EXEC,
    riskLevel: "L2",
    autoExecute: true,
    maxConcurrency: 3,
    nodes: { n1: nodePolicy("n1"), n2: nodePolicy("n2") },
    requireExecutionApproval: false,
    executor: "claude", approvedExecutor: APPROVED_EXECUTOR,
    rationale: "test",
    decidedAt: new Date().toISOString(),
    projectIdentity: { name: "test", canonicalRoot: "/test" },
    policySource: { path: "/test/policy.json", present: false, sha256: null, signature: "absent" },
    providerEndpoints: {},
    ...over,
  };
}

/** The full allowlist a node would get with no filtering at all. */
const FULL_ALLOWLIST = [
  "Read", "Grep", "Write", "Edit", "NotebookEdit", "Bash", "WebSearch", "WebFetch",
];

describe("PolicyDecision fail-closed resolution (Security work B)", () => {
  // ── fully covered node ───────────────────────────────────────────────────

  describe("fully covered node", () => {
    it("grants exactly the approved capabilities", () => {
      const r = resolveNodePolicy(decision(), "n1", "implement");
      expect(r.status).toBe("granted");
      expect(filterToolsByResolution(FULL_ALLOWLIST, r)).toEqual(FULL_ALLOWLIST);
    });

    it("narrows tools when the approved policy denies capabilities", () => {
      const d = decision({
        nodes: { n1: nodePolicy("n1", { allowFileWrite: false, allowShell: false, allowNetwork: false }) },
      });
      const r = resolveNodePolicy(d, "n1", "implement");
      expect(r.status).toBe("granted");
      expect(filterToolsByResolution(FULL_ALLOWLIST, r)).toEqual(["Read", "Grep"]);
    });
  });

  // ── node absent from an otherwise valid decision ─────────────────────────

  describe("node absent from an otherwise valid decision", () => {
    it("denies rather than granting the full allowlist", () => {
      const r = resolveNodePolicy(decision(), "n_missing", "implement");
      expect(r.status).toBe("denied");
      if (r.status !== "denied") return;
      expect(r.code).toBe("node_absent");
    });

    it("removes EVERY capability-gated tool — Write/Edit/Bash cannot reappear", () => {
      const r = resolveNodePolicy(decision(), "n_missing", "implement");
      const tools = filterToolsByResolution(FULL_ALLOWLIST, r);
      for (const gated of CAPABILITY_GATED_TOOLS) {
        expect(tools).not.toContain(gated);
      }
      expect(tools).toEqual(["Read", "Grep"]);
    });

    it("requires human approval, closing the bypass-by-omission path", () => {
      const r = resolveNodePolicy(decision(), "n_missing", "implement");
      expect(effectiveNodePolicy(r)!.requireHumanApproval).toBe(true);
    });

    /**
     * The core inversion this work removes: an INCOMPLETE decision must never
     * be more permissive than a COMPLETE one.
     */
    it("never grants more than a valid complete decision would", () => {
      const complete = resolveNodePolicy(decision(), "n1", "implement");
      const incomplete = resolveNodePolicy(decision({ nodes: {} }), "n1", "implement");

      const completeTools = filterToolsByResolution(FULL_ALLOWLIST, complete);
      const incompleteTools = filterToolsByResolution(FULL_ALLOWLIST, incomplete);

      expect(incompleteTools.length).toBeLessThanOrEqual(completeTools.length);
      for (const t of incompleteTools) expect(completeTools).toContain(t);
    });

    it("an empty nodes map grants nothing", () => {
      const r = resolveNodePolicy(decision({ nodes: {} }), "n1", "implement");
      expect(r.status).toBe("denied");
      expect(filterToolsByResolution(FULL_ALLOWLIST, r)).toEqual(["Read", "Grep"]);
    });
  });

  // ── malformed node entries ───────────────────────────────────────────────

  describe("malformed node entry", () => {
    const malformed: [string, unknown][] = [
      ["null", null],
      ["a string", "granted"],
      ["an array", []],
      ["missing allowShell", { nodeId: "n1", allowFileWrite: true, allowNetwork: true, allowGitOps: true, requireHumanApproval: false }],
      ["non-boolean allowFileWrite", { nodeId: "n1", allowFileWrite: "yes", allowShell: true, allowNetwork: true, allowGitOps: true, requireHumanApproval: false }],
      ["missing requireHumanApproval", { nodeId: "n1", allowFileWrite: true, allowShell: true, allowNetwork: true, allowGitOps: true }],
      ["empty object", {}],
    ];

    for (const [label, entry] of malformed) {
      it(`denies when the entry is ${label}`, () => {
        const d = decision({ nodes: { n1: entry as NodePolicy } });
        const r = resolveNodePolicy(d, "n1", "implement");
        expect(r.status).toBe("denied");
        expect(filterToolsByResolution(FULL_ALLOWLIST, r)).toEqual(["Read", "Grep"]);
        expect(effectiveNodePolicy(r)!.requireHumanApproval).toBe(true);
      });
    }

    it("isWellFormedNodePolicy accepts a complete entry", () => {
      expect(isWellFormedNodePolicy(nodePolicy("n1"))).toBe(true);
    });
  });

  // ── capability escalation attempts ───────────────────────────────────────

  describe("capability escalation attempts", () => {
    it("a decision claiming a node it does not define cannot widen tools", () => {
      // Attacker adds a permissive-looking top-level flag but no node entry.
      const d = decision({ nodes: {} }) as ExecutableDecision & Record<string, unknown>;
      d.allowFileWrite = true;
      d.allowShell = true;
      const r = resolveNodePolicy(d, "n1", "implement");
      expect(filterToolsByResolution(FULL_ALLOWLIST, r)).toEqual(["Read", "Grep"]);
    });

    it("prototype-pollution style keys do not satisfy node lookup", () => {
      const r = resolveNodePolicy(decision({ nodes: {} }), "constructor", "implement");
      expect(r.status).toBe("denied");
      const r2 = resolveNodePolicy(decision({ nodes: {} }), "__proto__", "implement");
      expect(r2.status).toBe("denied");
    });

    it("DENY_ALL is strictly narrower than any grant", () => {
      const deny = denyAllPolicy("n", "implement");
      expect(deny.allowFileWrite).toBe(false);
      expect(deny.allowShell).toBe(false);
      expect(deny.allowNetwork).toBe(false);
      expect(deny.allowGitOps).toBe(false);
      expect(deny.requireHumanApproval).toBe(true);
    });
  });

  // ── unenforced is a distinct, named outcome ──────────────────────────────

  describe("no decision configured", () => {
    it("reports unenforced rather than silently granting or denying", () => {
      expect(resolveNodePolicy(undefined, "n1", "implement").status).toBe("unenforced");
      expect(resolveNodePolicy(null, "n1", "implement").status).toBe("unenforced");
    });

    it("effectiveNodePolicy distinguishes unenforced from denied", () => {
      expect(effectiveNodePolicy(resolveNodePolicy(undefined, "n1", "t"))).toBeUndefined();
      expect(effectiveNodePolicy(resolveNodePolicy(decision({ nodes: {} }), "n1", "t"))).toBeDefined();
    });
  });
});

describe("PolicyDecision identity binding and staleness (Security work B)", () => {
  const now = Date.parse("2026-08-01T12:00:00.000Z");

  it("accepts a decision bound to the running execution", () => {
    const v = validateDecision(decision({ decidedAt: "2026-08-01T11:59:00.000Z" }), {
      executionId: EXEC,
      now,
    });
    expect(v.ok).toBe(true);
  });

  // ── stale execution ──────────────────────────────────────────────────────

  it("rejects a decision belonging to a different execution", () => {
    const v = validateDecision(decision({ executionId: "exec_someoneelse1" }), {
      executionId: EXEC,
      now,
    });
    expect(v).toMatchObject({ ok: false, code: "execution_mismatch" });
  });

  // ── stale plan ───────────────────────────────────────────────────────────

  it("rejects a decision made against a different plan", () => {
    const d = { ...decision(), planHash: "plan-A" };
    const v = validateDecision(d, { executionId: EXEC, planHash: "plan-B", now });
    expect(v).toMatchObject({ ok: false, code: "plan_mismatch" });
  });

  it("rejects an unbound decision when the caller requires a plan binding", () => {
    const v = validateDecision(decision(), { executionId: EXEC, planHash: "plan-B", now });
    expect(v).toMatchObject({ ok: false, code: "plan_mismatch" });
  });

  it("accepts a matching plan binding", () => {
    const d = { ...decision(), planHash: "plan-A", decidedAt: new Date(now - 60_000).toISOString() };
    expect(validateDecision(d, { executionId: EXEC, planHash: "plan-A", now }).ok).toBe(true);
  });

  // ── staleness ────────────────────────────────────────────────────────────

  it("rejects a decision older than the allowed age", () => {
    const v = validateDecision(decision({ decidedAt: "2026-07-01T00:00:00.000Z" }), {
      executionId: EXEC,
      maxAgeMs: 60 * 60 * 1000,
      now,
    });
    expect(v).toMatchObject({ ok: false, code: "decision_stale" });
  });

  it("rejects a decision dated in the future beyond clock skew", () => {
    const v = validateDecision(decision({ decidedAt: "2026-08-02T12:00:00.000Z" }), {
      executionId: EXEC,
      now,
    });
    expect(v).toMatchObject({ ok: false, code: "decision_stale" });
  });

  it("tolerates small clock skew", () => {
    const v = validateDecision(decision({ decidedAt: "2026-08-01T12:00:30.000Z" }), {
      executionId: EXEC,
      now,
    });
    expect(v.ok).toBe(true);
  });

  // ── malformed decisions ──────────────────────────────────────────────────

  const malformedDecisions: [string, unknown][] = [
    ["not an object", "decision"],
    ["null", null],
    ["an array", []],
    ["no nodes map", { executionId: EXEC, decidedAt: "2026-08-01T00:00:00.000Z" }],
    ["nodes is a string", { executionId: EXEC, nodes: "all", decidedAt: "2026-08-01T00:00:00.000Z" }],
    ["no executionId", { nodes: {}, decidedAt: "2026-08-01T00:00:00.000Z" }],
    ["empty executionId", { executionId: "", nodes: {}, decidedAt: "2026-08-01T00:00:00.000Z" }],
    ["no decidedAt", { executionId: EXEC, nodes: {} }],
    ["unparseable decidedAt", { executionId: EXEC, nodes: {}, decidedAt: "not-a-date" }],
  ];

  for (const [label, raw] of malformedDecisions) {
    it(`rejects a decision that is ${label}`, () => {
      const v = validateDecision(raw, { executionId: EXEC, now });
      expect(v.ok).toBe(false);
    });
  }

  it("rejects every omitted execution-level authority field", () => {
    for (const field of [
      "riskLevel", "autoExecute", "requireExecutionApproval", "maxConcurrency",
      "executor", "rationale",
    ]) {
      const raw = decision() as unknown as Record<string, unknown>;
      delete raw[field];
      expect(validateDecision(raw, { executionId: EXEC, now }), field).toMatchObject({
        ok: false,
        code: "decision_malformed",
      });
    }
  });

  it("rejects every omitted node-level authority field", () => {
    for (const field of [
      "nodeId", "nodeType", "effectiveRisk", "allowFileWrite", "allowShell",
      "allowNetwork", "allowGitOps", "requireHumanApproval", "modelTier", "provenance",
    ]) {
      const n = { ...nodePolicy("n1") } as unknown as Record<string, unknown>;
      delete n[field];
      const raw = decision({ nodes: { n1: n as unknown as NodePolicy } });
      expect(validateDecision(raw, { executionId: EXEC, now }), field).toMatchObject({
        ok: false,
        code: "decision_malformed",
      });
    }
  });

  it("computes a stable decision id that changes when a grant changes", () => {
    // decidedAt is part of the id; pin it so two decisions built a millisecond apart cannot differ.
    const at = { decidedAt: "2026-08-01T12:00:00.000Z" };
    const a = computeDecisionId(decision(at));
    const b = computeDecisionId(decision(at));
    expect(a).toBe(b);

    const widened = decision({
      ...at,
      nodes: { n1: nodePolicy("n1"), n2: nodePolicy("n2", { allowShell: true, allowFileWrite: true }) },
    });
    const narrowed = decision({
      ...at,
      nodes: { n1: nodePolicy("n1"), n2: nodePolicy("n2", { allowShell: false }) },
    });
    expect(computeDecisionId(widened)).not.toBe(computeDecisionId(narrowed));
  });

  it("binds every execution-effective model and harness field into decision identity", () => {
    const base = decision({ nodes: { n1: nodePolicy("n1", { model: "sonnet", harness: "claude" }) } });
    const changedModel = decision({ nodes: { n1: nodePolicy("n1", { model: "haiku", harness: "claude" }) } });
    const changedHarness = decision({ nodes: { n1: nodePolicy("n1", { model: "sonnet", harness: "codex" }) } });
    expect(computeDecisionId(changedModel)).not.toBe(computeDecisionId(base));
    expect(computeDecisionId(changedHarness)).not.toBe(computeDecisionId(base));
  });
});

describe("decision store — bound loading (Security work B)", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-decisions-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // ── absent / unreadable store ────────────────────────────────────────────

  it("reports an absent decision explicitly", () => {
    const r = loadBoundDecision(decisionPath(dir, EXEC), { executionId: EXEC });
    expect(r).toMatchObject({ ok: false, code: "decision_absent" });
  });

  it("reports an unreadable decision explicitly rather than as an empty grant", () => {
    const p = decisionPath(dir, EXEC);
    writeFileSync(p, "{ this is not json");
    const r = loadBoundDecision(p, { executionId: EXEC });
    expect(r).toMatchObject({ ok: false, code: "decision_unreadable" });
  });

  it("a truncated decision file is rejected, not partially obeyed", () => {
    const p = decisionPath(dir, EXEC);
    const full = JSON.stringify(decision(), null, 2);
    writeFileSync(p, full.slice(0, Math.floor(full.length / 2)));
    expect(loadBoundDecision(p, { executionId: EXEC }).ok).toBe(false);
  });

  // ── round trip ───────────────────────────────────────────────────────────

  it("round-trips a saved decision under the correct binding", () => {
    const p = decisionPath(dir, EXEC);
    saveDecision(p, decision(), { planHash: "plan-test" });
    const r = loadBoundDecision(p, { executionId: EXEC });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(Object.keys(r.decision.nodes).sort()).toEqual(["n1", "n2"]);
    expect(r.decisionId).toHaveLength(64);
  });

  it("rejects a saved decision loaded under a different execution", () => {
    const p = decisionPath(dir, EXEC);
    saveDecision(p, decision(), { planHash: "plan-test" });
    expect(loadBoundDecision(p, { executionId: "exec_other00000001" })).toMatchObject({
      ok: false,
      code: "execution_mismatch",
    });
  });

  it("binds the plan when saved with one", () => {
    const p = decisionPath(dir, EXEC);
    const planHash = computePlanHash({ nodes: [{ id: "n1" }, { id: "n2" }] })!;
    saveDecision(p, decision(), { planHash });

    expect(loadBoundDecision(p, { executionId: EXEC, planHash }).ok).toBe(true);
    expect(loadBoundDecision(p, { executionId: EXEC, planHash: "other" })).toMatchObject({
      ok: false,
      code: "plan_mismatch",
    });
  });

  it("computePlanHash is order-independent but content-sensitive", () => {
    expect(computePlanHash({ nodes: [{ id: "a" }, { id: "b" }] })).toBe(
      computePlanHash({ nodes: [{ id: "b" }, { id: "a" }] })
    );
    expect(computePlanHash({ nodes: [{ id: "a" }] })).not.toBe(
      computePlanHash({ nodes: [{ id: "a" }, { id: "b" }] })
    );
  });

  // ── concurrent replacement ───────────────────────────────────────────────

  describe("concurrent replacement attempt", () => {
    it("a decision swapped for a foreign one is rejected on the next load", () => {
      const p = decisionPath(dir, EXEC);
      saveDecision(p, decision(), { planHash: "plan-test" });
      expect(loadBoundDecision(p, { executionId: EXEC }).ok).toBe(true);

      // Attacker replaces the file with a permissive decision for another execution.
      saveDecision(p, decision({ executionId: "exec_attacker00001" }), { planHash: "plan-test" });
      expect(loadBoundDecision(p, { executionId: EXEC })).toMatchObject({
        ok: false,
        code: "execution_mismatch",
      });
    });

    it("a decision swapped for a plan-mismatched one is rejected", () => {
      const p = decisionPath(dir, EXEC);
      saveDecision(p, decision(), { planHash: "plan-A" });
      saveDecision(p, decision(), { planHash: "plan-EVIL" });
      expect(loadBoundDecision(p, { executionId: EXEC, planHash: "plan-A" })).toMatchObject({
        ok: false,
        code: "plan_mismatch",
      });
    });

    it("writes are atomic — a reader never sees a partial decision", () => {
      const p = decisionPath(dir, EXEC);
      saveDecision(p, decision(), { planHash: "plan-test" });
      const first = readFileSync(p, "utf8");
      expect(() => JSON.parse(first)).not.toThrow();

      saveDecision(p, decision({ rationale: "second write with a much longer rationale ".repeat(50) }), { planHash: "plan-test" });
      expect(() => JSON.parse(readFileSync(p, "utf8"))).not.toThrow();
    });

    it("leaves no temp files behind", () => {
      const p = decisionPath(dir, EXEC);
      saveDecision(p, decision(), { planHash: "plan-test" });
      expect(readdirSync(dir).filter(f => f.includes(".tmp"))).toEqual([]);
    });
  });

  // ── symlink destination ──────────────────────────────────────────────────

  describe("symlinked destination", () => {
    it("refuses to load an authority decision through a symlink", () => {
      const outside = join(dir, "outside-read.json");
      saveDecision(outside, decision(), { planHash: "plan-test" });
      const p = join(dir, `${EXEC}.json`);
      symlinkSync(outside, p);

      // Third cycle RC-2: a symlinked authority leaf is its own contradiction
      // code, distinguishable from both absence and an unreadable body.
      expect(loadBoundDecision(p, { executionId: EXEC })).toMatchObject({
        ok: false,
        code: "decision_contradiction",
      });
    });

    it("refuses to write a decision through a symlink", () => {
      const outside = join(dir, "outside.json");
      writeFileSync(outside, "{}");
      const linked = join(dir, "decisions");
      mkdirSync(linked, { recursive: true, mode: 0o700 });
      const p = join(linked, `${EXEC}.json`);
      symlinkSync(outside, p);

      expect(() => saveDecision(p, decision(), { planHash: "plan-test" })).toThrow(
        PersistedStateContradictionError
      );
      // The link target was not written through.
      expect(readFileSync(outside, "utf8")).toBe("{}");
    });
  });
});

// ─── U026 / U030: transitive Bash closure ───────────────────────────────────

describe("transitive capability closure for Bash (ADR-003 U026)", () => {
  const CAPS = ["allowShell", "allowFileWrite", "allowNetwork", "allowGitOps"] as const;

  /** Full cross-product over the four capabilities that a shell subsumes. */
  it("grants Bash only when ALL four capabilities are granted", () => {
    for (let mask = 0; mask < 16; mask++) {
      const over: Partial<NodePolicy> = {};
      CAPS.forEach((c, i) => { (over as Record<string, boolean>)[c] = Boolean(mask & (1 << i)); });
      const d = decision({ nodes: { n1: nodePolicy("n1", over) } });
      const tools = filterToolsByResolution(FULL_ALLOWLIST, resolveNodePolicy(d, "n1", "implement"));
      const expected = mask === 0b1111;
      expect(tools.includes("Bash"), `mask ${mask.toString(2).padStart(4, "0")}`).toBe(expected);
    }
  });

  it("grantsShell is the single source of that rule", () => {
    expect(grantsShell(nodePolicy("n1"))).toBe(true);
    for (const c of CAPS) {
      expect(grantsShell(nodePolicy("n1", { [c]: false })), `${c} denied`).toBe(false);
    }
  });

  it("a shell-granted, write-denied node cannot write via Bash", () => {
    // The concrete bypass: Write/Edit stripped, Bash retained, shell writes files.
    const d = decision({
      nodes: { n1: nodePolicy("n1", { allowShell: true, allowFileWrite: false }) },
    });
    const tools = filterToolsByResolution(FULL_ALLOWLIST, resolveNodePolicy(d, "n1", "implement"));
    expect(tools).not.toContain("Write");
    expect(tools).not.toContain("Edit");
    expect(tools).not.toContain("Bash");
  });

  it("denied nodes never receive Bash regardless of the allowlist", () => {
    const r = resolveNodePolicy(decision({ nodes: {} }), "n1", "implement");
    expect(filterToolsByResolution(["Bash"], r)).toEqual([]);
  });
});

// ─── P3-D-R1 Region R-C — isWellFormedNodePolicy carrier validation ───────────

describe("P3-D-R1 R-C — isWellFormedNodePolicy: present-only carrier validation", () => {
  it("absent assignment: well-formed (T14 backward compatibility)", () => {
    // Pre-P3-D-R1 carrier-less record remains well-formed — no new refusal
    expect(isWellFormedNodePolicy(nodePolicy("n1"))).toBe(true);
  });

  it("well-formed assignment {engaged:false, reasonCodes:[]} is accepted", () => {
    const np = nodePolicy("n1", { assignment: { engaged: false, reasonCodes: [] } });
    expect(isWellFormedNodePolicy(np)).toBe(true);
  });

  it("well-formed assignment {engaged:true, reasonCodes:['plan_hint_honored']} is accepted", () => {
    const np = nodePolicy("n1", { assignment: { engaged: true, reasonCodes: ["plan_hint_honored"] } });
    expect(isWellFormedNodePolicy(np)).toBe(true);
  });

  it("assignment.engaged must be boolean — non-boolean is rejected", () => {
    const np = { ...nodePolicy("n1"), assignment: { engaged: "yes", reasonCodes: [] } };
    expect(isWellFormedNodePolicy(np)).toBe(false);
  });

  it("assignment.reasonCodes must be array — object is rejected", () => {
    const np = { ...nodePolicy("n1"), assignment: { engaged: false, reasonCodes: {} } };
    expect(isWellFormedNodePolicy(np)).toBe(false);
  });

  it("assignment.reasonCodes elements must be strings — number element rejected", () => {
    const np = { ...nodePolicy("n1"), assignment: { engaged: true, reasonCodes: [1, 2] } };
    expect(isWellFormedNodePolicy(np)).toBe(false);
  });

  it("assignment must be a plain object — array carrier is rejected", () => {
    const np = { ...nodePolicy("n1"), assignment: [] };
    expect(isWellFormedNodePolicy(np)).toBe(false);
  });

  it("null assignment is rejected (only undefined/absent is allowed for backward compat)", () => {
    const np = { ...nodePolicy("n1"), assignment: null };
    expect(isWellFormedNodePolicy(np)).toBe(false);
  });
});

// ─── P3-D-R1 Region R-D — computeDecisionId carrier participation ─────────────

describe("P3-D-R1 R-D — computeDecisionId: assignment carrier participates in decision hash", () => {
  let rdDir: string;
  beforeEach(() => { rdDir = mkdtempSync(join(tmpdir(), "aegis-rd-")); mkdirSync(join(rdDir, "decisions")); });
  afterEach(() => { rmSync(rdDir, { recursive: true, force: true }); });

  const RD_ROOT = "/tmp/test-rd";

  function makeDecision(np: NodePolicy): ExecutableDecision {
    return {
      executionId: EXEC,
      riskLevel: "L2",
      autoExecute: true,
      maxConcurrency: 3,
      nodes: { n1: np },
      requireExecutionApproval: false,
      executor: "claude",
      approvedExecutor: APPROVED_EXECUTOR,
      rationale: "r-d test",
      decidedAt: new Date().toISOString(),
      projectIdentity: { name: "test", canonicalRoot: RD_ROOT },
      policySource: { path: join(RD_ROOT, "policy.json"), present: false, sha256: null, signature: "absent" },
      providerEndpoints: {},
    };
  }

  it("changing engaged from false to true changes decisionId", () => {
    const id1 = computeDecisionId(makeDecision(nodePolicy("n1", { assignment: { engaged: false, reasonCodes: [] } })));
    const id2 = computeDecisionId(makeDecision(nodePolicy("n1", { assignment: { engaged: true, reasonCodes: [] } })));
    expect(id1).not.toBe(id2);
  });

  it("changing reasonCodes content changes decisionId", () => {
    const id1 = computeDecisionId(makeDecision(nodePolicy("n1", { assignment: { engaged: true, reasonCodes: [] } })));
    const id2 = computeDecisionId(makeDecision(nodePolicy("n1", { assignment: { engaged: true, reasonCodes: ["plan_hint_honored"] } })));
    expect(id1).not.toBe(id2);
  });

  it("reordering reasonCodes changes decisionId — order is semantic", () => {
    const id1 = computeDecisionId(makeDecision(nodePolicy("n1", { assignment: { engaged: true, reasonCodes: ["node_type_default", "risk_floor_raised"] } })));
    const id2 = computeDecisionId(makeDecision(nodePolicy("n1", { assignment: { engaged: true, reasonCodes: ["risk_floor_raised", "node_type_default"] } })));
    expect(id1).not.toBe(id2);
  });

  it("absent assignment produces a different hash than present carrier", () => {
    const id1 = computeDecisionId(makeDecision(nodePolicy("n1")));
    const id2 = computeDecisionId(makeDecision(nodePolicy("n1", { assignment: { engaged: false, reasonCodes: [] } })));
    expect(id1).not.toBe(id2);
  });

  it("T9/T10 integration: tampering persisted carrier fails requireDecisionId", () => {
    // Build and persist a decision with the carrier, tamper engaged, verify rejection
    const np = nodePolicy("n1", { assignment: { engaged: true, reasonCodes: ["plan_hint_honored"] } });
    const dec = makeDecision(np);
    const planHash = computePlanHash({ nodes: [{ id: "n1" }] })!;
    const dPath = join(rdDir, "decisions", `${EXEC}.json`);
    saveDecision(dPath, dec, { planHash });

    const raw = JSON.parse(readFileSync(dPath, "utf8")) as Record<string, unknown>;
    const nodes = raw.nodes as Record<string, Record<string, unknown>>;
    const a = nodes["n1"]!.assignment as Record<string, unknown>;
    a.engaged = false; // tamper
    writeFileSync(dPath, JSON.stringify(raw));

    const r = loadBoundDecision(dPath, {
      executionId: EXEC, planHash, requireDecisionId: true,
      maxAgeMs: 24 * 60 * 60 * 1000,
      requiredNodeIds: ["n1"], canonicalRoot: RD_ROOT,
    });
    expect(r.ok).toBe(false);
    expect((r as { code: string }).code).toBe("decision_identity_mismatch");
  });
});

// ─── P4-A additive governed reviewer carrier coverage ───────────────────────

describe("P4-A — reviewerAssignment present-only validation", () => {
  const valid = {
    role: "audit_judge" as const,
    modelId: "claude-sonnet-4-6",
    modelTier: "sonnet" as const,
    runtimeClass: "claude" as const,
    invocationProfileId: "aegis:invocation-profile:default@v1",
  };

  it("accepts an absent pre-P4 carrier and an exact present carrier", () => {
    expect(isWellFormedNodePolicy(nodePolicy("n1"))).toBe(true);
    expect(isWellFormedNodePolicy(nodePolicy("n1", { reviewerAssignment: valid }))).toBe(true);
  });

  it.each([
    null,
    undefined,
    [],
    { ...valid, role: "task_executor" },
    { ...valid, modelId: "" },
    { ...valid, modelTier: "unknown" },
    { ...valid, runtimeClass: "other" },
    { ...valid, invocationProfileId: "" },
  ])("rejects malformed present carrier %#", (reviewerAssignment) => {
    expect(isWellFormedNodePolicy({ ...nodePolicy("n1"), reviewerAssignment })).toBe(false);
  });
});

describe("P4-A — reviewerAssignment conditional decision-id append", () => {
  const carrier = {
    role: "audit_judge" as const,
    modelId: "claude-sonnet-4-6",
    modelTier: "sonnet" as const,
    runtimeClass: "claude" as const,
    invocationProfileId: "aegis:invocation-profile:default@v1",
  };

  it("changes identity for carrier insertion, removal, or field substitution", () => {
    const absent = decision({ nodes: { n1: nodePolicy("n1") } });
    const present = decision({ nodes: { n1: nodePolicy("n1", { reviewerAssignment: carrier }) } });
    expect(computeDecisionId(absent)).not.toBe(computeDecisionId(present));
    for (const changed of [
      { ...carrier, role: "task_reviewer" as const },
      { ...carrier, modelId: "claude-opus-4-6" },
      { ...carrier, modelTier: "opus" as const },
      { ...carrier, runtimeClass: "other" as "claude" },
      { ...carrier, invocationProfileId: "profile:other" },
    ]) {
      const mutated = decision({ nodes: { n1: nodePolicy("n1", { reviewerAssignment: changed }) } });
      expect(computeDecisionId(mutated)).not.toBe(computeDecisionId(present));
    }
  });
});
