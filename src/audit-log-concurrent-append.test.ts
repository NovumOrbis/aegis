/**
 * F5 regression tests: AuditLog.append() re-seeds seq/prevHash from the log
 * tail inside a locked critical section, so a long-lived instance self-heals
 * after any out-of-band append (another instance in this process, or another
 * process entirely). Before this fix, the orchestrator's long-lived instance
 * and cancelRun's fresh instance deterministically produced duplicate seq
 * numbers and an HMAC fork on every mid-execution cancel
 * (docs/verification/F5-cancel-chain-break-investigation.md).
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  existsSync,
  rmSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
} from "fs";
import { randomUUID } from "crypto";
import { spawn } from "child_process";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { AuditLog } from "./audit-log.js";
import { captureAuditDomain } from "./audit-authority.js";

const SECRET = "f5-concurrent-test-secret";
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aegis-f5-append-"));
  process.env["AEGIS_HMAC_SECRET"] = SECRET;
});
afterEach(() => {
  delete process.env["AEGIS_HMAC_SECRET"];
  delete process.env["AEGIS_LOCK_STALE_MS"];
  delete process.env["AEGIS_LOCK_TIMEOUT_MS"];
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
});

function logPath(name = "audit-log.jsonl"): string {
  return join(dir, name);
}

function rawSeqs(path: string): number[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => (JSON.parse(l) as { seq: number }).seq);
}

describe("AuditLog.append — tail re-seed across instances (F5)", () => {
  it("two instances interleaving appends never duplicate seq and keep the chain valid (the cancel-collision shape)", () => {
    const path = logPath();
    const orchestrator = new AuditLog(path); // long-lived instance (Path A)
    orchestrator.append("NODE_STARTED", "exec_f5", { node_id: "n1" });

    // Out-of-band writer with a fresh instance (Path B — cancelRun's shape).
    const canceller = new AuditLog(path);
    canceller.append("ABORTED", "exec_f5", { reason: "human cancel" });

    // The long-lived instance appends again — previously seq collided here.
    orchestrator.append("NODE_COMPLETED", "exec_f5", { node_id: "n1", tokens_used: 10 });

    const seqs = rawSeqs(path);
    expect(seqs).toEqual([1, 2, 3]);
    expect(new AuditLog(path).verify()).toEqual({ valid: true });
  });

  it("re-seeds correctly when the same instance's log was externally advanced between two of its appends", () => {
    const path = logPath();
    const a = new AuditLog(path);
    a.append("PLAN_CREATED", "exec_x", {});

    const b = new AuditLog(path);
    b.append("NODE_STARTED", "exec_x", { node_id: "n1" });
    b.append("NODE_PAUSED", "exec_x", { node_id: "n1", source: "dashboard" });
    b.append("NODE_RESUMED", "exec_x", { node_id: "n1", source: "dashboard" });

    const entry = a.append("NODE_COMPLETED", "exec_x", { node_id: "n1" });
    expect(entry.seq).toBe(5); // adopted the external tip (4), not its cached 1
    expect(new AuditLog(path).verify()).toEqual({ valid: true });
  });

  it("stress: 5 instances × 100 round-robin interleaved appends → unique monotonic seqs, valid chain", () => {
    const path = logPath();
    const instances = Array.from({ length: 5 }, () => new AuditLog(path));
    for (let round = 0; round < 100; round++) {
      for (const inst of instances) {
        inst.append("AUDIT_PASS", "exec_stress", { round });
      }
    }
    const seqs = rawSeqs(path);
    expect(seqs.length).toBe(500);
    expect(seqs).toEqual(Array.from({ length: 500 }, (_, i) => i + 1));
    expect(new AuditLog(path).verify()).toEqual({ valid: true });
  });

  it("first append on a fresh (missing) log file still starts at seq 1", () => {
    const path = logPath("fresh.jsonl");
    const log = new AuditLog(path);
    const e = log.append("PLAN_CREATED", "exec_fresh", {});
    expect(e.seq).toBe(1);
    expect(new AuditLog(path).verify()).toEqual({ valid: true });
  });

  it("a torn (malformed) trailing line does not break re-seed — append walks back to the last parseable entry", () => {
    const path = logPath();
    const log = new AuditLog(path);
    log.append("PLAN_CREATED", "exec_torn", {});
    log.append("NODE_STARTED", "exec_torn", { node_id: "n1" });
    // Simulate a torn write from a crashed process: a partial trailing line.
    appendFileSync(path, '{"seq":3,"event":"NODE_COMP', "utf8");

    const e = new AuditLog(path).append("ABORTED", "exec_torn", { reason: "x" });
    expect(e.seq).toBe(3); // chained after the last COMPLETE entry (seq 2)
  });

  it("broken-chain behavior is preserved: appends continue from the tail seq with a fresh genesis anchor, and never duplicate seq", () => {
    const path = logPath();
    const log = new AuditLog(path);
    log.append("PLAN_CREATED", "exec_broken", {});
    log.append("NODE_STARTED", "exec_broken", { node_id: "n1" });

    // Tamper a byte mid-file → chain invalid.
    const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
    const tampered = (lines[0] as string).replace('"PLAN_CREATED"', '"PLAN_CREATED "');
    writeFileSync(path, [tampered, ...lines.slice(1)].join("\n") + "\n", "utf8");

    const broken = new AuditLog(path); // warns + flags chain broken
    const e1 = broken.append("ABORTED", "exec_broken", { reason: "x" });
    expect(e1.seq).toBe(3); // no duplicate seq even on a broken log
    const e2 = broken.append("EXECUTION_COMPLETED", "exec_broken", {});
    expect(e2.seq).toBe(4);

    // Still invalid until an explicit repair — the fix must not silently
    // launder a tampered chain.
    expect(new AuditLog(path).verify().valid).toBe(false);
    const repairer = new AuditLog(path);
    // This chain really was tampered with, so repairing it launders unverified
    // history — which now requires explicit authorization and an accountable
    // operator, and leaves a signed provenance trail behind.
    const result = repairer.repair({ operator: "test-operator", allowUnverified: true });
    expect(result?.resignedUnverified).toBeGreaterThan(0);
    expect(new AuditLog(path).verify()).toEqual({ valid: true });
    // ...and the laundering stays visible after the fact.
    expect(new AuditLog(path).verifyWithProvenance()).toMatchObject({
      valid: true,
      repaired: true,
      provenanceSignaturesValid: true,
    });
  });

  it("append after repair() chains correctly", () => {
    const path = logPath();
    const log = new AuditLog(path);
    log.append("PLAN_CREATED", "exec_rep", {});
    log.append("NODE_STARTED", "exec_rep", { node_id: "n1" });
    // Healthy chain: no unverified entries, so no laundering authorization needed.
    log.repair({ operator: "test-operator" });
    log.append("NODE_COMPLETED", "exec_rep", { node_id: "n1" });
    expect(new AuditLog(path).verify()).toEqual({ valid: true });
    expect(rawSeqs(path)).toEqual([1, 2, 3]);
  });

  it("a stale lock file from a dead process is broken automatically (crash recovery)", () => {
    const path = logPath();
    // Fake an abandoned lock: dead pid, old mtime is not even needed since
    // pid liveness fails first. Bare-pid content is the pre-hardening lock
    // format — breaking it also covers mixed-version coexistence.
    writeFileSync(path + ".lock", "999999999", "utf8");
    const log = new AuditLog(path);
    const e = log.append("PLAN_CREATED", "exec_stale", {});
    expect(e.seq).toBe(1);
    expect(existsSync(path + ".lock")).toBe(false); // released after append
  });

  // ── Lock-hardening regressions (post-merge adversarial audit) ──
  // The original scheme created the lock empty and wrote the pid separately;
  // waiters treated empty/unreadable locks as dead and unlinked them
  // instantly, so ≥10 concurrent writer processes corrupted the chain on
  // every trial. These tests pin the hardened behavior.

  it("an EMPTY fresh lock (holder mid-create, or unreadable to us) is NOT broken instantly — waiter respects the staleness window", () => {
    process.env["AEGIS_LOCK_STALE_MS"] = "400";
    process.env["AEGIS_LOCK_TIMEOUT_MS"] = "3000";
    const path = logPath();
    writeFileSync(path + ".lock", "", "utf8"); // exists, no pid — age 0
    const t0 = Date.now();
    const e = new AuditLog(path).append("PLAN_CREATED", "exec_empty", {});
    const waited = Date.now() - t0;
    expect(e.seq).toBe(1);
    // Must have waited out the staleness window rather than breaking a
    // possibly-live lock on "empty ⇒ dead" reasoning.
    expect(waited).toBeGreaterThanOrEqual(350);
  });

  it("a lock held by a LIVE unrelated pid (pid-reuse shape) is recovered by staleness within a SINGLE append call (timeout > staleness)", () => {
    process.env["AEGIS_LOCK_STALE_MS"] = "400";
    process.env["AEGIS_LOCK_TIMEOUT_MS"] = "3000";
    const path = logPath();
    // process.pid is definitely alive and will never release this lock.
    writeFileSync(path + ".lock", `${process.pid}:not-a-real-holder`, "utf8");
    const t0 = Date.now();
    const e = new AuditLog(path).append("PLAN_CREATED", "exec_reuse", {});
    const waited = Date.now() - t0;
    expect(e.seq).toBe(1);
    expect(waited).toBeGreaterThanOrEqual(350); // waited for staleness
    expect(waited).toBeLessThan(3000);          // …but did not time out
  });

  it("a non-file lock path fails closed immediately instead of spinning or mutating it", () => {
    const path = logPath();
    mkdirSync(path + ".lock");
    const t0 = Date.now();
    expect(() => new AuditLog(path).append("PLAN_CREATED", "exec_dir", {}))
      .toThrow(/append lock is not a regular file/);
    const waited = Date.now() - t0;
    expect(waited).toBeLessThan(5000);
  });

  it("a holder whose lock was stale-broken does NOT unlink the thief's lock on release (token-checked release)", () => {
    process.env["AEGIS_LOCK_STALE_MS"] = "300";
    const path = logPath();
    type Lockable = { [k: string]: (domain?: ReturnType<typeof captureAuditDomain>) => void };
    const a = new AuditLog(path) as unknown as Lockable;
    a["acquireAppendLock"]!(captureAuditDomain(path));
    const old = new Date(Date.now() - 1000);
    utimesSync(path + ".lock", old, old); // A held past staleness
    const b = new AuditLog(path) as unknown as Lockable;
    b["acquireAppendLock"]!(captureAuditDomain(path)); // B legitimately breaks A's stale lock
    const thiefToken = readFileSync(path + ".lock", "utf8");
    expect(() => a["releaseAppendLock"]!()).toThrow(/identity changed|token changed/);
    expect(readFileSync(path + ".lock", "utf8")).toBe(thiefToken);
    b["releaseAppendLock"]!();
    expect(existsSync(path + ".lock")).toBe(false);
  });

  it("a planted symlink append lock fails before the external target changes", () => {
    const path = logPath();
    const victim = join(dir, "lock-victim.txt");
    writeFileSync(victim, "UNCHANGED", "utf8");
    symlinkSync(victim, path + ".lock");
    expect(() => new AuditLog(path).append("PLAN_CREATED", "exec_locklink", {}))
      .toThrow(/append lock is not a regular file|symlink/i);
    expect(readFileSync(victim, "utf8")).toBe("UNCHANGED");
  });

  it("revalidates the audit parent after deterministic pre-lock substitution", () => {
    const path = logPath();
    const original = dirname(path);
    const replacement = join(tmpdir(), `aegis-lock-parent-replacement-${randomUUID()}`);
    mkdirSync(replacement);
    const log = new AuditLog(path, undefined, {
      beforeLockMutation: phase => {
        if (phase !== "create") return;
        renameSync(original, original + ".old");
        symlinkSync(replacement, original);
      },
    });
    try {
      expect(() => log.append("PLAN_CREATED", "exec_parent_swap", {}))
        .toThrow(/anchor|root generation|symlink|changed/i);
      expect(existsSync(join(replacement, "audit-log.jsonl.lock"))).toBe(false);
    } finally {
      unlinkSync(original);
      renameSync(original + ".old", original);
      rmSync(replacement, { recursive: true, force: true });
    }
  });

  it("cross-process: TEN concurrent writer processes produce a valid chain with unique seqs (pre-hardening: failed every trial)", async () => {
    const path = logPath();
    const script = join(dir, "writer10.mjs");
    const distAuditLog = join(__dirname, "..", "dist", "audit-log.js");
    writeFileSync(
      script,
      `
import { AuditLog } from ${JSON.stringify(distAuditLog)};
const [, , logPath, tag] = process.argv;
const log = new AuditLog(logPath);
for (let i = 0; i < 40; i++) log.append("AUDIT_PASS", "exec_ten", { tag, i });
`,
      "utf8"
    );
    const run = (tag: string) =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, [script, path, tag], {
          env: { ...process.env, AEGIS_HMAC_SECRET: SECRET },
          stdio: ["ignore", "ignore", "pipe"],
        });
        let stderr = "";
        child.stderr.on("data", (c: Buffer) => { stderr += c.toString(); });
        child.on("exit", (code) =>
          code === 0 ? resolve() : reject(new Error(`writer ${tag} exited ${code}: ${stderr}`))
        );
        child.on("error", reject);
      });
    await Promise.all(Array.from({ length: 10 }, (_, i) => run(`p${i}`)));

    const seqs = rawSeqs(path);
    expect(seqs.length).toBe(400);
    expect(seqs).toEqual(Array.from({ length: 400 }, (_, i) => i + 1));
    expect(new AuditLog(path).verify()).toEqual({ valid: true });
  }, 60_000);

  it("repair() heartbeats its lock so a long re-sign is not stale-broken and no concurrent append is lost", async () => {
    process.env["AEGIS_LOCK_STALE_MS"] = "150";
    process.env["AEGIS_LOCK_TIMEOUT_MS"] = "20000";
    const path = logPath();
    // Build a log big enough that repair() outlives the staleness window.
    // Content just needs to be re-signable JSONL; hmacs may be garbage.
    const lines: string[] = [];
    for (let i = 1; i <= 30_000; i++) {
      lines.push(JSON.stringify({ ts: "t", event: "AUDIT_PASS", execution_id: "e", seq: i, hmac: "x" }));
    }
    writeFileSync(path, lines.join("\n") + "\n", "utf8");

    const repairer = join(dir, "repairer.mjs");
    const distAuditLog = join(__dirname, "..", "dist", "audit-log.js");
    writeFileSync(
      repairer,
      `
import { AuditLog } from ${JSON.stringify(distAuditLog)};
new AuditLog(process.argv[2]).repair({ operator: "test-repairer", allowUnverified: true });
`,
      "utf8"
    );
    const child = spawn(process.execPath, [repairer, path], {
      env: { ...process.env, AEGIS_HMAC_SECRET: SECRET },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (c: Buffer) => { stderr += c.toString(); });
    const repairDone = new Promise<void>((resolve, reject) => {
      child.on("exit", (code) =>
        code === 0 ? resolve() : reject(new Error(`repairer exited ${code}: ${stderr}`)));
    });
    // Append concurrently while the repair runs; each append contends for the
    // same lock. Pre-heartbeat, one of these would stale-break the repair's
    // lock mid-rewrite and the rewrite would drop the interleaved append.
    const appender = new AuditLog(path);
    let appended = 0;
    const interval = setInterval(() => {
      appender.append("NODE_RETRY", "exec_rep", { n: appended });
      appended++;
    }, 10);
    await repairDone;
    clearInterval(interval);

    const count = readFileSync(path, "utf8").split("\n").filter(Boolean).length;
    expect(count).toBe(30_000 + appended);
    expect(appended).toBeGreaterThan(0); // the race actually happened
    expect(new AuditLog(path).verify()).toEqual({ valid: true });
  }, 60_000);

  it("performance sanity: 500 locked+re-seeded appends stay well under 10ms each on average", () => {
    const path = logPath();
    const log = new AuditLog(path);
    const start = Date.now();
    for (let i = 0; i < 500; i++) {
      log.append("AUDIT_PASS", "exec_perf", { i });
    }
    const perAppendMs = (Date.now() - start) / 500;
    expect(perAppendMs).toBeLessThan(10);
    expect(new AuditLog(path).verify()).toEqual({ valid: true });
  });

  it("cross-process: two child processes appending concurrently produce a valid chain with unique seqs", async () => {
    const path = logPath();
    const script = join(dir, "writer.mjs");
    const distAuditLog = join(__dirname, "..", "dist", "audit-log.js");
    writeFileSync(
      script,
      `
import { AuditLog } from ${JSON.stringify(distAuditLog)};
const [, , logPath, tag, countStr] = process.argv;
const log = new AuditLog(logPath);
for (let i = 0; i < Number(countStr); i++) {
  log.append("AUDIT_PASS", "exec_xproc", { tag, i });
}
`,
      "utf8"
    );

    const run = (tag: string) =>
      new Promise<number>((resolve, reject) => {
        const child = spawn(process.execPath, [script, path, tag, "50"], {
          env: { ...process.env, AEGIS_HMAC_SECRET: SECRET },
          stdio: ["ignore", "ignore", "pipe"],
        });
        let stderr = "";
        child.stderr.on("data", (c: Buffer) => { stderr += c.toString(); });
        child.on("exit", (code) => {
          if (code === 0) resolve(0);
          else reject(new Error(`writer ${tag} exited ${code}: ${stderr}`));
        });
        child.on("error", reject);
      });

    await Promise.all([run("a"), run("b")]);

    const seqs = rawSeqs(path);
    expect(seqs.length).toBe(100);
    expect(seqs).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
    expect(new AuditLog(path).verify()).toEqual({ valid: true });
  }, 30_000);
});
