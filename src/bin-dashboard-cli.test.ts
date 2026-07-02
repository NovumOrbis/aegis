/**
 * `aegis dashboard` CLI mode-switching tests (v4.1).
 *
 * cmdDashboard in bin/aegis.js forwards args to bin/aegis-dashboard.js
 * unchanged, except it appends `--canvas` when the caller gave neither
 * `--exec` nor `--canvas` — so `aegis dashboard` with no flags now defaults
 * to the project-wide canvas view instead of requiring an execution id.
 *
 * The dashboard process never exits on its own (long-running server), so
 * these tests spawn the real CLI, read the startup JSON line that the
 * grandchild (aegis-dashboard.js, stdio:"inherit") writes to the inherited
 * stdout, then kill the whole process tree.
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "fs";
import { execFileSync } from "child_process";
import { tmpdir } from "os";
import { join } from "path";
import { ChildProcess, spawn } from "child_process";

const ROOT = process.cwd();
const BIN = join(ROOT, "bin", "aegis.js");
const STARTUP_TIMEOUT_MS = 8000;

interface CliHandle {
  child: ChildProcess;
  tmpDir: string;
  startupInfo: Record<string, unknown>;
}

function killTree(pid: number) {
  try {
    const out = execFileSync("ps", ["-axo", "ppid,pid"], { encoding: "utf8" });
    for (const line of out.split("\n")) {
      const [ppidRaw, pidRaw] = line.trim().split(/\s+/);
      if (Number(ppidRaw) !== pid) continue;
      const cpid = Number(pidRaw);
      if (cpid) { try { process.kill(cpid, "SIGKILL"); } catch { /* already gone */ } }
    }
  } catch { /* ps may find nothing, or not be available */ }
  try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
}

/** Spawn `node bin/aegis.js dashboard <args>` and resolve once the startup JSON line appears. */
function spawnDashboardCli(args: string[], extraEnv: Record<string, string> = {}): Promise<CliHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-dash-cli-test-"));
    const aegisRoot = join(tmpDir, ".aegis-root");
    mkdirSync(aegisRoot, { recursive: true });
    const logPath = join(tmpDir, "audit-log.jsonl");
    writeFileSync(logPath, "");

    const child = spawn(
      process.execPath,
      [BIN, "dashboard", ...args, "--no-open"],
      {
        cwd: tmpDir,
        env: {
          ...process.env,
          AEGIS_ROOT: aegisRoot,
          AEGIS_AUDIT_LOG: logPath,
          AEGIS_APPROVALS_DIR: join(tmpDir, "approvals"),
          AEGIS_HMAC_SECRET: "test-secret-for-dashboard-cli-tests",
          ...extraEnv,
        },
        stdio: ["pipe", "pipe", "pipe"],
      }
    );

    const timer = setTimeout(() => {
      if (child.pid) killTree(child.pid);
      reject(new Error(`Dashboard CLI startup timed out after ${STARTUP_TIMEOUT_MS}ms`));
    }, STARTUP_TIMEOUT_MS);

    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      const lines = stdout.split("\n");
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const info = JSON.parse(line);
          if (info.url && info.port) {
            clearTimeout(timer);
            resolve({ child, tmpDir, startupInfo: info });
            return;
          }
        } catch { /* skip non-JSON lines (the banner text etc.) */ }
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code !== 0 && code !== null) {
        reject(new Error(`CLI exited with code ${code} before starting.\nstderr: ${stderr}`));
      }
    });
  });
}

describe("aegis CLI: dashboard mode switching", () => {
  let handle: CliHandle | null = null;

  afterEach(() => {
    if (handle) {
      if (handle.child.pid) killTree(handle.child.pid);
      try { rmSync(handle.tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      handle = null;
    }
  });

  it("defaults to canvas mode when no --exec or --canvas flag is given", async () => {
    handle = await spawnDashboardCli([]);
    expect(handle.startupInfo.mode).toBe("canvas");
  });

  it("still launches detail mode, unchanged, when --exec <id> is given", async () => {
    handle = await spawnDashboardCli(["--exec", "exec_cli_test"]);
    expect(handle.startupInfo.mode).toBe("detail");
    expect(handle.startupInfo.executionId).toBe("exec_cli_test");
  });

  it("launches canvas mode when --canvas is given explicitly (no duplicate-flag issue)", async () => {
    handle = await spawnDashboardCli(["--canvas"]);
    expect(handle.startupInfo.mode).toBe("canvas");
  });
});
