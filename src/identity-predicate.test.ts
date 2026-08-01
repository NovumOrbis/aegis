/**
 * Identity-predicate regressions (third cycle, RC-4 — row RB3-02).
 *
 * `IdentitySnapshot` records mode, UID and GID because ADR-004 requires them to
 * be observed at every checkpoint — but the shared `sameObject` predicate
 * compared device and inode only. Changing the mode, owner or group of an
 * authority root, parent, leaf, cleanup target, audit domain or persisted-state
 * destination WITHOUT replacing the object therefore left every revalidation in
 * the system reporting "same object" and authorizing the operation, despite the
 * ownership change having been observed and recorded.
 *
 * Every revalidation site delegates to this one predicate, so the unit case
 * below is the root assertion and the production cases prove each site class
 * inherits it.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { observeIdentity, sameObject, OutputScope, type IdentitySnapshot } from "./output-paths.js";
import { atomicWriteFile } from "./atomic-file.js";
import { AuditLog } from "./audit-log.js";
import { protectedCleanup } from "./protected-cleanup.js";
import { securePersistedAppend } from "./persisted-append.js";
import { captureAuditDomain } from "./audit-authority.js";
import { performRepair } from "./audit-repair.js";
import { cleanupWorktree, createWorktree } from "./worktree-manager.js";

const EXEC = "exec_identity00001";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aegis-identity-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function snapshot(overrides: Partial<IdentitySnapshot> = {}): IdentitySnapshot {
  return {
    dev: 1n,
    ino: 42n,
    type: "file",
    mode: 0o600,
    uid: 501,
    gid: 20,
    ...overrides,
  };
}

describe("RB3-02 — sameObject compares ownership and permission, not only dev/ino", () => {
  it("accepts two observations of an unchanged object", () => {
    expect(sameObject(snapshot(), snapshot())).toBe(true);
  });

  it("refuses a mode change on the same dev/ino", () => {
    expect(sameObject(snapshot(), snapshot({ mode: 0o644 }))).toBe(false);
  });

  it("refuses a UID change on the same dev/ino", () => {
    expect(sameObject(snapshot(), snapshot({ uid: 0 }))).toBe(false);
  });

  it("refuses a GID change on the same dev/ino", () => {
    expect(sameObject(snapshot(), snapshot({ gid: 0 }))).toBe(false);
  });

  it("still refuses a different object and an unusable inode", () => {
    expect(sameObject(snapshot(), snapshot({ ino: 43n }))).toBe(false);
    expect(sameObject(snapshot(), snapshot({ dev: 2n }))).toBe(false);
    expect(sameObject(snapshot({ ino: 0n }), snapshot({ ino: 0n }))).toBe(false);
  });
});

describe("RB3-02 — every revalidation site class inherits the widened predicate", () => {
  it("persisted-state destination: a mode change between capture and publication refuses", () => {
    const p = join(dir, "state.json");
    atomicWriteFile(p, "ORIGINAL");
    const captured = observeIdentity(p)!;
    chmodSync(p, 0o644);

    expect(() =>
      atomicWriteFile(p, "REPLACEMENT", 0o600, {
        priorState: { kind: "replace", identity: captured },
      })
    ).toThrow(/is not the object the caller captured/);
    expect(readFileSync(p, "utf8")).toBe("ORIGINAL");
  });

  it("persisted-state parent: a parent mode change between capture and mutation refuses", () => {
    const parent = join(dir, "appendable");
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const p = join(parent, "log.jsonl");
    securePersistedAppend(p, "first\n");

    expect(() =>
      securePersistedAppend(p, "second\n", 0o600, {
        beforeMutation: () => chmodSync(parent, 0o755),
      })
    ).toThrow(/parent/);
    expect(readFileSync(p, "utf8")).toBe("first\n");
  });

  it("output leaf: a leaf mode change between capture and publication refuses", () => {
    const root = join(dir, "outputs", EXEC);
    const scope = OutputScope.open(root, EXEC);
    scope.writeLeaf("n1", "ORIGINAL");
    const leaf = scope.physicalLeafPath("n1");
    chmodSync(leaf, 0o644);

    // The scope re-observes the leaf, so the widened predicate is exercised at
    // publication: the captured object no longer matches what is there.
    const captured = observeIdentity(leaf)!;
    chmodSync(leaf, 0o600);
    expect(() =>
      atomicWriteFile(leaf, "REPLACEMENT", 0o600, {
        priorState: { kind: "replace", identity: captured },
      })
    ).toThrow(/is not the object the caller captured/);
    expect(readFileSync(leaf, "utf8")).toBe("ORIGINAL");
  });

  it("audit domain: a domain-root mode change after capture refuses the repair", () => {
    const auditDir = join(dir, "audit");
    mkdirSync(auditDir, { recursive: true, mode: 0o700 });
    const logPath = join(auditDir, "audit-log.jsonl");
    const log = new AuditLog(logPath, "identity-suite-secret");
    log.append("PLAN_CREATED", EXEC, { goal: "g" });
    log.append("NODE_STARTED", EXEC, { node_id: "n1" });
    const before = readFileSync(logPath, "utf8");

    // The retained domain snapshot is exactly what AuditLog.repair captures and
    // hands to performRepair. Changing the domain root's mode without replacing
    // it was previously invisible to revalidateAuditDomain.
    const domain = captureAuditDomain(logPath);
    chmodSync(auditDir, 0o755);

    expect(() =>
      performRepair(logPath, "identity-suite-secret", { operator: "op" }, domain)
    ).toThrow(/audit domain root generation changed/);

    chmodSync(auditDir, 0o700);
    expect(readFileSync(logPath, "utf8")).toBe(before);
    expect(readdirSync(auditDir)).not.toContain("quarantine");
  });

  it("cleanup target: an ownership-metadata change refuses the removal", () => {
    const approvedRoot = join(dir, "workspaces");
    const target = join(approvedRoot, EXEC, "n1");
    mkdirSync(target, { recursive: true, mode: 0o700 });
    writeFileSync(join(target, "keep.txt"), "KEEP", { mode: 0o600 });
    const captured = observeIdentity(target)!;

    // Same object, different permissions — previously indistinguishable.
    chmodSync(target, 0o755);

    const result = protectedCleanup(target, {
      approvedRoot,
      executionId: EXEC,
      expectedTargetIdentity: captured,
    });

    expect(result.status).toBe("retained");
    expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("KEEP");
  });

  it("workspace root: a mode change after creation refuses cleanup", () => {
    const workspacesRoot = join(dir, "workspaces");
    const ctx = createWorktree(EXEC, "n1", {
      workspacesRoot,
      targetDir: dir,
      runner: () => "false",
    });
    writeFileSync(join(ctx.workspaceAuthorityRoot, "keep.txt"), "KEEP", { mode: 0o600 });

    // Same object, different permissions, between creation capture and cleanup.
    chmodSync(ctx.workspaceAuthorityRoot, 0o755);

    const result = cleanupWorktree(ctx, { targetDir: dir, runner: () => "" });
    expect(result.status).toBe("retained");
    expect(readFileSync(join(ctx.workspaceAuthorityRoot, "keep.txt"), "utf8")).toBe("KEEP");
  });
});
