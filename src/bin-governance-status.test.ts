/**
 * v5.1 CLI/dashboard parity: `aegis governance-status <execution_id>`.
 *
 * This is a thin CLI wrapper around `projectGovernanceView` — the exact
 * read-only projection the dashboard's `GET /api/execution/:id/governance`
 * already serves (governance-view.test.ts covers that projection's domain
 * logic in depth). This file only exercises the new wiring: the compiled
 * CLI recognizes the command, loads `governance-view.js` into the engine,
 * and prints the projection as JSON.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AuditLog } from "./audit-log.js";

const ROOT = process.cwd();
const BIN = join(ROOT, "bin", "aegis.js");
const SECRET = "cli-governance-status-test-secret";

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

function snapshotTree(root: string): string {
  const rows: string[] = [];
  const visit = (directory: string, relative: string): void => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      const entry = relative.length === 0 ? name : join(relative, name);
      const stat = lstatSync(path);
      if (stat.isDirectory()) {
        rows.push(`${entry}/<dir>`);
        visit(path, entry);
      } else if (stat.isSymbolicLink()) {
        rows.push(`${entry}/<symlink:${readlinkSync(path)}>`);
      } else {
        rows.push(`${entry}/<file:${readFileSync(path).toString("base64")}>`);
      }
    }
  };
  visit(root, "");
  return rows.join("\n");
}

describe("aegis CLI: governance-status", () => {
  let dir: string;
  let env: Record<string, string>;

  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "ignore" });
  }, 120000);

  beforeEach(() => {
    dir = mktempRoot();
    env = { AEGIS_ROOT: dir };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function mktempRoot(): string {
    return mkdtempSync(join(tmpdir(), "aegis-governance-status-root-"));
  }

  it("fails with a clear usage error when no execution_id is given", () => {
    const r = runCli(["governance-status"], env);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("missing execution_id");
  });

  it("rejects an invalid execution_id without changing the filesystem", () => {
    const before = snapshotTree(dir);
    const r = runCli(["governance-status", "bad/id"], env);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("invalid execution_id");
    expect(snapshotTree(dir)).toBe(before);
  });

  it("prints a well-formed projection for an execution with no recorded evidence yet", () => {
    const before = snapshotTree(dir);
    const r = runCli(["governance-status", "exec_never_started"], env);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.executionId).toBe("exec_never_started");
    expect(parsed.status).toBeNull();
    expect(parsed.auditIntegrity).toBe("verified");
    // Same shape the dashboard's governance API returns — acceptance and
    // human evidence (feedback/owner signoff) are always present, even when
    // empty, not just plan-approval state.
    expect(parsed).toHaveProperty("acceptance");
    expect(parsed).toHaveProperty("humanEvidence");
    expect(parsed).toHaveProperty("controls");
    expect(snapshotTree(dir)).toBe(before);
  });

  it("does not create a project directory or keyfile for a nonexistent named project", () => {
    const before = snapshotTree(dir);
    const r = runCli(["governance-status", "exec_unknown", "--project", "missing_project"], env);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ project: "missing_project", auditIntegrity: "verified" });
    expect(snapshotTree(dir)).toBe(before);
  });

  it("projects an existing valid audit without appending to it", () => {
    const projectRoot = join(dir, "projects", "existing_project");
    mkdirSync(projectRoot, { recursive: true, mode: 0o700 });
    const auditPath = join(projectRoot, "audit-log.jsonl");
    const log = new AuditLog(auditPath, SECRET);
    log.append("PLAN_CREATED", "exec_valid", { goal: "inspect the service" });
    writeFileSync(join(projectRoot, "keyfile"), SECRET, { mode: 0o600 });
    const before = snapshotTree(dir);

    const r = runCli(["governance-status", "exec_valid", "--project", "existing_project"], {
      ...env,
      AEGIS_HMAC_SECRET: "",
    });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({
      executionId: "exec_valid",
      project: "existing_project",
      state: "reserved",
      auditIntegrity: "verified",
    });
    expect(snapshotTree(dir)).toBe(before);
  });

  it("fails closed on a malformed existing audit and preserves its bytes", () => {
    const projectRoot = join(dir, "projects", "malformed_project");
    mkdirSync(projectRoot, { recursive: true, mode: 0o700 });
    const auditPath = join(projectRoot, "audit-log.jsonl");
    writeFileSync(auditPath, "{malformed audit\n", "utf8");
    const before = snapshotTree(dir);

    const r = runCli(["governance-status", "exec_malformed", "--project", "malformed_project"], env);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({
      executionId: "exec_malformed",
      state: "audit_integrity_failed",
      auditIntegrity: "failed",
    });
    expect(snapshotTree(dir)).toBe(before);
  });

  it("never appends governance-status output as a new audit event", () => {
    const projectRoot = join(dir, "projects", "append_check_project");
    mkdirSync(projectRoot, { recursive: true, mode: 0o700 });
    const auditPath = join(projectRoot, "audit-log.jsonl");
    const log = new AuditLog(auditPath, SECRET);
    log.append("PLAN_CREATED", "exec_no_append", { goal: "inspect the service" });
    const beforeBytes = readFileSync(auditPath);
    const beforeEvents = new AuditLog(auditPath, SECRET).read();

    const r = runCli(["governance-status", "exec_no_append", "--project", "append_check_project"], env);
    expect(r.code).toBe(0);
    expect(readFileSync(auditPath)).toEqual(beforeBytes);
    expect(new AuditLog(auditPath, SECRET).read()).toEqual(beforeEvents);
  });
});
