/**
 * Tests for v4.4 scoped approvals (approval-ledger.ts): the three scopes,
 * category-wide (Q3) coverage, execution-scope expiry on completion, session
 * persistence, and disk round-trips.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  emptyLedger,
  recordApproval,
  isPreApproved,
  clearExecutionApprovals,
  loadLedger,
  saveLedger,
  ledgerPath,
  type ScopedApproval,
} from "./approval-ledger.js";

const NOW = "2026-06-23T00:00:00Z";
function approval(o: Partial<ScopedApproval> & { scope: ScopedApproval["scope"] }): ScopedApproval {
  return { executionId: "exec_1", grantedAt: NOW, ...o };
}
const node = (id: string, type: string) => ({ id, type });

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "aegis-ledger-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// ─── Coverage semantics ──────────────────────────────────────────────────────

describe("isPreApproved", () => {
  it("a category-wide execution grant covers ALL nodes of that type (Q3)", () => {
    const l = recordApproval(emptyLedger(), approval({ scope: "execution", nodeType: "implement" }));
    expect(isPreApproved(l, node("n1", "implement"), "exec_1")).toBe(true);
    expect(isPreApproved(l, node("n9", "implement"), "exec_1")).toBe(true);
    // ...but not a different node type.
    expect(isPreApproved(l, node("n2", "research"), "exec_1")).toBe(false);
  });

  it("a once grant covers only the specific node it named", () => {
    const l = recordApproval(emptyLedger(), approval({ scope: "once", nodeId: "n1" }));
    expect(isPreApproved(l, node("n1", "implement"), "exec_1")).toBe(true);
    expect(isPreApproved(l, node("n2", "implement"), "exec_1")).toBe(false);
  });

  it("execution-scoped grants do not leak into a different execution", () => {
    const l = recordApproval(emptyLedger(), approval({ scope: "execution", nodeType: "implement" }));
    expect(isPreApproved(l, node("n1", "implement"), "exec_1")).toBe(true);
    expect(isPreApproved(l, node("n1", "implement"), "exec_2")).toBe(false);
  });

  it("a session-scoped grant covers its type across DIFFERENT executions", () => {
    const l = recordApproval(emptyLedger(), approval({ scope: "session", nodeType: "deliver" }));
    expect(isPreApproved(l, node("n1", "deliver"), "exec_1")).toBe(true);
    expect(isPreApproved(l, node("n5", "deliver"), "exec_77")).toBe(true);
  });

  it("an empty ledger pre-approves nothing", () => {
    expect(isPreApproved(emptyLedger(), node("n1", "implement"), "exec_1")).toBe(false);
  });
});

// ─── recordApproval immutability ──────────────────────────────────────────────

describe("recordApproval", () => {
  it("returns a new ledger and does not mutate the input", () => {
    const base = emptyLedger();
    const next = recordApproval(base, approval({ scope: "once", nodeId: "n1" }));
    expect(base.approvals).toHaveLength(0);
    expect(next.approvals).toHaveLength(1);
  });
});

// ─── clearExecutionApprovals ──────────────────────────────────────────────────

describe("clearExecutionApprovals", () => {
  it("drops execution + once grants for the completed execution but keeps session grants", () => {
    let l = emptyLedger();
    l = recordApproval(l, approval({ scope: "execution", nodeType: "implement" }));
    l = recordApproval(l, approval({ scope: "once", nodeId: "n1" }));
    l = recordApproval(l, approval({ scope: "session", nodeType: "deliver" }));
    const cleared = clearExecutionApprovals(l, "exec_1");
    expect(cleared.approvals).toHaveLength(1);
    expect(cleared.approvals[0]!.scope).toBe("session");
  });

  it("leaves grants from OTHER executions untouched", () => {
    let l = emptyLedger();
    l = recordApproval(l, approval({ scope: "execution", nodeType: "implement", executionId: "exec_1" }));
    l = recordApproval(l, approval({ scope: "execution", nodeType: "implement", executionId: "exec_2" }));
    const cleared = clearExecutionApprovals(l, "exec_1");
    expect(cleared.approvals).toHaveLength(1);
    expect(cleared.approvals[0]!.executionId).toBe("exec_2");
  });

  it("an execution-scoped node stops being pre-approved after its execution clears", () => {
    let l = recordApproval(emptyLedger(), approval({ scope: "execution", nodeType: "implement" }));
    expect(isPreApproved(l, node("n1", "implement"), "exec_1")).toBe(true);
    l = clearExecutionApprovals(l, "exec_1");
    expect(isPreApproved(l, node("n1", "implement"), "exec_1")).toBe(false);
  });
});

// ─── Persistence ──────────────────────────────────────────────────────────────

describe("ledger persistence", () => {
  it("round-trips a ledger through disk", () => {
    const file = ledgerPath(dir, "exec_1");
    let l = emptyLedger();
    l = recordApproval(l, approval({ scope: "execution", nodeType: "implement" }));
    l = recordApproval(l, approval({ scope: "once", nodeId: "n3" }));
    saveLedger(file, l);
    const loaded = loadLedger(file);
    expect(loaded.approvals).toHaveLength(2);
    expect(isPreApproved(loaded, node("n7", "implement"), "exec_1")).toBe(true);
  });

  it("loading an absent ledger file yields an empty ledger", () => {
    expect(loadLedger(join(dir, "nope.json"))).toEqual(emptyLedger());
  });

  it("loading a malformed ledger file fails closed to empty", () => {
    const file = ledgerPath(dir, "exec_bad");
    writeFileSync(file, "{ not json", "utf8");
    expect(loadLedger(file)).toEqual(emptyLedger());
  });

  it("creates no approval file through a symlinked ledger parent", () => {
    const outside = join(dir, "outside-approvals");
    mkdirSync(outside);
    const linked = join(dir, "linked-approvals");
    symlinkSync(outside, linked);
    expect(() => saveLedger(ledgerPath(linked, "exec_1"), emptyLedger()))
      .toThrow(/symlink|platform alias/);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("loading a ledger through a planted symlink fails closed to empty", () => {
    const outside = join(dir, "outside-ledger.json");
    writeFileSync(outside, JSON.stringify({
      approvals: [approval({ scope: "execution", nodeType: "implement" })],
    }));
    const file = ledgerPath(dir, "exec_linked");
    symlinkSync(outside, file);
    expect(loadLedger(file)).toEqual(emptyLedger());
  });

  it("ledgerPath is namespaced by execution id", () => {
    expect(ledgerPath("/a/b", "exec_9")).toBe(join("/a/b", "exec_9.ledger.json"));
  });
});
