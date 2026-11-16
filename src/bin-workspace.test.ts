/**
 * v4.3 CLI: `aegis workspace <create|list|clean>` — isolated worktrees for
 * external-project execution. Spawned against the compiled dist/, mirroring
 * bin-cost-summary.test.ts. Plain-directory tests point --target at a non-git
 * tmp dir; one test stands up a real git repo to exercise the worktree path.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import { mkdtempSync, rmSync, existsSync, writeFileSync, mkdirSync, readFileSync, readdirSync, readlinkSync } from "fs";
import { tmpdir } from "os";
import { join, relative } from "path";
import { AuditLog, type EventType } from "./audit-log.js";

const ROOT = process.cwd();
const BIN = join(ROOT, "bin", "aegis.js");
const SECRET = "cli-workspace-test-secret";

interface CliResult { code: number; stdout: string; stderr: string }

function runCli(args: string[], env: Record<string, string>): CliResult {
  try {
    const stdout = execFileSync("node", [BIN, ...args], {
      env: { ...process.env, AEGIS_HMAC_SECRET: SECRET, ...env },
      encoding: "utf8",
    });
    return { code: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status?: number; stdout?: Buffer | string; stderr?: Buffer | string };
    return { code: e.status ?? 1, stdout: e.stdout?.toString() ?? "", stderr: e.stderr?.toString() ?? "" };
  }
}

function snapshotTree(root: string): string {
  const entries: string[] = [];
  const visit = (directory: string): void => {
    const children = readdirSync(directory, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const child of children) {
      const path = join(directory, child.name);
      const name = relative(root, path);
      if (child.isDirectory()) {
        entries.push(`${name}/`);
        visit(path);
      } else if (child.isFile()) {
        entries.push(`${name}:${readFileSync(path).toString("base64")}`);
      } else if (child.isSymbolicLink()) {
        entries.push(`${name}->${readlinkSync(path, "utf8")}`);
      }
    }
  };
  visit(root);
  return entries.join("\n");
}

describe("aegis CLI: workspace create/list/clean", () => {
  let dir: string;        // AEGIS_ROOT
  let target: string;     // a non-git working dir
  let logPath: string;
  let env: Record<string, string>;

  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "ignore" });
  }, 120000);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-ws-root-"));
    target = mkdtempSync(join(tmpdir(), "aegis-ws-target-"));
    logPath = join(dir, "audit-log.jsonl");
    env = { AEGIS_ROOT: dir, AEGIS_AUDIT_LOG: logPath };
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
  });

  function createWorkspace(executionId: string): { workspace_authority_root: string } {
    const result = runCli(["workspace", "create", executionId, "--target", target], env);
    expect(result.code).toBe(0);
    const created = JSON.parse(result.stdout) as { workspace_authority_root: string };
    writeFileSync(join(created.workspace_authority_root, "deliverable.txt"), `deliverable-${executionId}`, "utf8");
    return created;
  }

  function appendAudit(event: string, executionId: string, fields: Record<string, unknown>): void {
    new AuditLog(logPath, SECRET).append(event as EventType, executionId, fields);
  }

  function appendCancellationRequest(executionId: string): void {
    appendAudit("CANCELLATION_REQUESTED", executionId, {
      source: "terminal",
      cancel_request_id: `cancel_${executionId}`,
      cancellation_contract: "aegis.cancellation.v1",
      settle_deadline_ms: Date.now() + 30_000,
      termination_scope: "direct_owned_children",
    });
  }

  it("create makes a plain isolated directory for a non-git target", () => {
    const r = runCli(["workspace", "create", "exec_ws1", "--target", target], env);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.created).toBe(true);
    expect(parsed.is_git_worktree).toBe(false);
    expect(existsSync(parsed.workspace_authority_root)).toBe(true);
    expect(parsed.workspace_authority_root).toContain(join("workspaces", "exec_ws1", "_execution"));
    expect(parsed.checkout_root).toBe(join(parsed.workspace_authority_root, "checkout"));
  });

  it("create logs WORKSPACE_CREATED and keeps the HMAC chain intact", () => {
    runCli(["workspace", "create", "exec_ws2", "--target", target], env);
    const verify = runCli(["verify-chain"], env);
    expect(verify.code).toBe(0);
    expect(JSON.parse(verify.stdout).valid).toBe(true);
    const event = readFileSync(logPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map(line => JSON.parse(line))
      .find(entry => entry.event === "WORKSPACE_CREATED");
    expect(event.authority_root_identity).toMatchObject({ type: "dir" });
    expect(BigInt(event.authority_root_identity.ino)).toBeGreaterThan(0n);
    expect(event.platform_capability_record.operationContext).toBe("workspace-create");
    expect(event.platform_capability_record.capabilities).toHaveLength(8);
  });

  it("list reports the created workspace path", () => {
    const created = JSON.parse(runCli(["workspace", "create", "exec_ws3", "--target", target], env).stdout);
    const r = runCli(["workspace", "list", "exec_ws3"], env);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.workspace_authority_root).toBe(created.workspace_authority_root);
    expect(parsed.exists).toBe(true);
  });

  it("list fails cleanly for an execution with no workspace", () => {
    const r = runCli(["workspace", "list", "no-such-exec"], env);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("no workspace found");
  });

  it("clean --force removes the workspace and logs WORKSPACE_CLEANED", () => {
    const created = JSON.parse(runCli(["workspace", "create", "exec_ws4", "--target", target], env).stdout);
    writeFileSync(join(created.workspace_authority_root, "deliverable.txt"), "code", "utf8");
    const r = runCli(["workspace", "clean", "exec_ws4", "--force", "--target", target], env);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).cleaned).toBe(true);
    expect(existsSync(created.workspace_authority_root)).toBe(false);
    const verify = runCli(["verify-chain"], env);
    expect(JSON.parse(verify.stdout).valid).toBe(true);
  });

  it("clean refuses without --force (workspace may hold the deliverable)", () => {
    runCli(["workspace", "create", "exec_ws5", "--target", target], env);
    const r = runCli(["workspace", "clean", "exec_ws5"], env);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("--force");
  });

  it("clean retains a replacement workspace whose audit-recorded identity differs", () => {
    const created = JSON.parse(runCli(["workspace", "create", "exec_wsforeign", "--target", target], env).stdout);
    rmSync(created.workspace_authority_root, { recursive: true, force: true });
    mkdirSync(created.workspace_authority_root, { recursive: true });
    writeFileSync(join(created.workspace_authority_root, "someone-elses-data.txt"), "FOREIGN");

    const r = runCli(["workspace", "clean", "exec_wsforeign", "--force", "--target", target], env);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ cleaned: false, outcome: "retained" });
    expect(readFileSync(join(created.workspace_authority_root, "someone-elses-data.txt"), "utf8")).toBe("FOREIGN");
  });

  it("clean retains when the latest signed workspace record lacks identity", () => {
    const executionId = "exec_wslegacy";
    const created = JSON.parse(runCli(["workspace", "create", executionId, "--target", target], env).stdout);
    const legacy = {
      event: "WORKSPACE_CREATED",
      execution_id: executionId,
      fields: {
        node_id: "_execution",
        workspace_authority_root: created.workspace_authority_root,
        checkout_root: created.checkout_root,
        is_git_worktree: false,
        status: "ready",
      },
    };
    new AuditLog(logPath, SECRET).append(legacy.event as EventType, executionId, legacy.fields);

    const r = runCli(["workspace", "clean", executionId, "--force", "--target", target], env);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ cleaned: false, outcome: "retained" });
    expect(existsSync(created.workspace_authority_root)).toBe(true);
  });

  it("clean retains a workspace whose signed record has no generation token, with a clear reason", () => {
    const created = runCli(["workspace", "create", "exec_wsgen1", "--target", target], env);
    const root = JSON.parse(created.stdout).workspace_authority_root as string;
    writeFileSync(join(root, "deliverable.txt"), "KEEP");
    // Re-sign the creation record the way a record made before the token
    // existed looks: complete identity, no authority_root_generation.
    const log = new AuditLog(logPath, SECRET);
    const original = log.read("exec_wsgen1").find(event => event.event === "WORKSPACE_CREATED")!;
    const { ts: _ts, event: _event, execution_id: _id, seq: _seq, hmac: _hmac, prev_hmac: _prev,
      authority_root_generation: generation, ...payload } = original as unknown as Record<string, unknown>;
    expect(generation).toMatch(/^[0-9a-f]{64}$/);
    log.append("WORKSPACE_CREATED" as EventType, "exec_wsgen1", payload);

    const r = runCli(["workspace", "clean", "exec_wsgen1", "--force", "--target", target], env);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.cleaned).toBe(false);
    expect(out.outcome).toBe("retained");
    expect(out.reason).toMatch(/carries no generation token; remove the directory manually/);
    expect(readFileSync(join(root, "deliverable.txt"), "utf8")).toBe("KEEP");
  });

  it("create --in-place does not create a workspace", () => {
    const r = runCli(["workspace", "create", "exec_ws6", "--in-place"], env);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.created).toBe(false);
    expect(parsed.in_place).toBe(true);
  });

  it("create makes a real git worktree when the target is a git repo", () => {
    // Stand up a minimal git repo with one commit so `worktree add` works.
    const git = (args: string[]) => execFileSync("git", ["-C", target, ...args], {
      encoding: "utf8",
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
    });
    git(["init", "-q"]);
    writeFileSync(join(target, "README.md"), "hi", "utf8");
    git(["add", "."]);
    git(["commit", "-q", "-m", "init"]);

    const r = runCli(["workspace", "create", "exec_wsgit", "--target", target], env);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.is_git_worktree).toBe(true);
    expect(existsSync(parsed.workspace_authority_root)).toBe(true);

    // Git created the CHECKOUT child; Aegis created and owns the authority root.
    expect(parsed.checkout_root).toBe(join(parsed.workspace_authority_root, "checkout"));
    expect(existsSync(parsed.checkout_root)).toBe(true);
    expect(parsed.status).toBe("ready");

    // The worktree is registered on the aegis/<exec>-<node> branch.
    const branch = "aegis/exec_wsgit-_execution";
    const branches = execFileSync("git", ["-C", target, "branch", "--list", branch], { encoding: "utf8" });
    expect(branches).toContain(branch);

    // Clean it back up through the CLI so the repo is left tidy.
    const clean = runCli(["workspace", "clean", "exec_wsgit", "--force", "--target", target], env);
    expect(clean.code).toBe(0);
    expect(existsSync(parsed.workspace_authority_root)).toBe(false);
  });

  it.each([
    { label: "A", fields: { reason: "human cancel" } },
    { label: "B", fields: { human_cancelled: true } },
    { label: "C", fields: { user_cancelled: true } },
  ])("$label: legacy human cancellation refuses cleanup and preserves the workspace", ({ label, fields }) => {
    const executionId = `exec_ws_legacy_${label.toLowerCase()}`;
    const created = createWorkspace(executionId);
    const before = snapshotTree(created.workspace_authority_root);
    appendAudit("ABORTED", executionId, fields);

    const result = runCli(["workspace", "clean", executionId, "--force", "--target", target], env);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("--accept-unproven-termination");
    expect(existsSync(created.workspace_authority_root)).toBe(true);
    expect(snapshotTree(created.workspace_authority_root)).toBe(before);
  });

  it("D: structured G2 human cancellation remains protected without termination proof", () => {
    const executionId = "exec_ws_structured_cancel";
    const created = createWorkspace(executionId);
    const before = snapshotTree(created.workspace_authority_root);
    appendAudit("ABORTED", executionId, {
      cause: "human_cancellation",
      cancel_request_id: `cancel_${executionId}`,
    });

    const result = runCli(["workspace", "clean", executionId, "--force", "--target", target], env);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("--accept-unproven-termination");
    expect(existsSync(created.workspace_authority_root)).toBe(true);
    expect(snapshotTree(created.workspace_authority_root)).toBe(before);
  });

  it("E: an ordinary completed run keeps the pre-G2 cleanup behavior", () => {
    const executionId = "exec_ws_completed";
    const created = createWorkspace(executionId);
    appendAudit("EXECUTION_COMPLETED", executionId, {
      total_tokens: 0,
      duration_seconds: 0,
      nodes_completed: 1,
      nodes_failed: 0,
    });

    const result = runCli(["workspace", "clean", executionId, "--force", "--target", target], env);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ cleaned: true, outcome: "removed" });
    expect(existsSync(created.workspace_authority_root)).toBe(false);
  });

  it("F: an ordinary failed run keeps the pre-G2 cleanup behavior", () => {
    const executionId = "exec_ws_failed";
    const created = createWorkspace(executionId);
    appendAudit("ABORTED", executionId, { reason: "runtime crash" });

    const result = runCli(["workspace", "clean", executionId, "--force", "--target", target], env);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ cleaned: true, outcome: "removed" });
    expect(existsSync(created.workspace_authority_root)).toBe(false);
  });

  it("G: the explicit legacy termination-risk override proceeds and records acknowledgement", () => {
    const executionId = "exec_ws_legacy_override";
    const created = createWorkspace(executionId);
    appendAudit("ABORTED", executionId, { reason: "human cancel" });

    const result = runCli([
      "workspace", "clean", executionId, "--force", "--accept-unproven-termination", "--target", target,
    ], env);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ cleaned: true, outcome: "removed" });
    const cleaned = readFileSync(logPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map(line => JSON.parse(line) as Record<string, unknown>)
      .find(event => event.event === "WORKSPACE_CLEANED" && event.execution_id === executionId);
    expect(cleaned).toMatchObject({
      termination_scope: "direct_owned_children",
      accept_unproven_termination: true,
      termination_proof: "explicit_operator_override",
    });
    expect(existsSync(created.workspace_authority_root)).toBe(false);
  });

  it("H: the legacy override does not bypass an actively unconfirmed G2 cancellation", () => {
    const executionId = "exec_ws_unconfirmed";
    const created = createWorkspace(executionId);
    const before = snapshotTree(created.workspace_authority_root);
    appendCancellationRequest(executionId);

    const result = runCli([
      "workspace", "clean", executionId, "--force", "--accept-unproven-termination", "--target", target,
    ], env);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("termination is not confirmed");
    expect(existsSync(created.workspace_authority_root)).toBe(true);
    expect(snapshotTree(created.workspace_authority_root)).toBe(before);
  });
});
