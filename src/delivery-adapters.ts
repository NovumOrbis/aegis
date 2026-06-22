/**
 * Aegis Delivery Adapters — P4
 *
 * Three adapters for delivering execution output:
 *   git    — commit output files to a branch
 *   file   — write output to a directory
 *   callback — POST to a webhook URL
 *
 * All adapters write a delivery receipt to the audit log.
 */

import { existsSync, mkdirSync, writeFileSync } from "fs";
import { dirname, isAbsolute, resolve } from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import type { AuditLog } from "./audit-log.js";

const BRANCH_NAME_RE = /^[a-zA-Z0-9/_.-]+$/;

/**
 * Resolve `fileName` against `baseDir` and reject the result unless it stays
 * inside `baseDir` — blocks `..` segments, absolute paths, and symlink-style
 * escapes regardless of how the path string is spelled (SEC-3). Exported so the
 * workspace layer (worktree-manager) reuses the exact same guard for files
 * written inside an isolated workspace.
 */
export function safePath(baseDir: string, fileName: string): string {
  if (!fileName || fileName.trim().length === 0) {
    throw new Error("Path traversal detected: empty filename");
  }
  if (fileName.includes("..") || isAbsolute(fileName)) {
    throw new Error(`Path traversal detected: ${fileName}`);
  }
  const base = resolve(baseDir);
  const full = resolve(base, fileName);
  if (full !== base && !full.startsWith(base + "/")) {
    throw new Error(`Path traversal detected: ${fileName}`);
  }
  return full;
}

// ─── Types ──────────────────────────────────────────────────────────────────

export type DeliveryMethod = "git" | "file" | "callback";

export interface GitDeliveryConfig {
  method: "git";
  branch: string;
  commitMessage?: string;
  files: Array<{ path: string; content: string }>;
}

export interface FileDeliveryConfig {
  method: "file";
  outputDir: string;
  files: Array<{ name: string; content: string }>;
}

export interface CallbackDeliveryConfig {
  method: "callback";
  webhookUrl: string;
  payload: Record<string, unknown>;
  secret?: string;
}

export type DeliveryConfig = GitDeliveryConfig | FileDeliveryConfig | CallbackDeliveryConfig;

export interface DeliveryResult {
  method: DeliveryMethod;
  success: boolean;
  receipt: string;
  deliveredAt: string;
  error?: string;
}

export type ShellExecutor = (cmd: string, args: string[]) => Promise<string>;
export type FetchExecutor = typeof fetch;

// ─── Adapters ────────────────────────────────────────────────────────────────

const execFileAsync = promisify(execFile);

async function defaultShellExec(cmd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(cmd, args, { timeout: 30_000 });
  return stdout.trim();
}

// ── Git Adapter ──

async function deliverGit(
  config: GitDeliveryConfig,
  executionId: string,
  auditLog: AuditLog | undefined,
  exec: ShellExecutor
): Promise<DeliveryResult> {
  const now = new Date().toISOString();
  const message = config.commitMessage ?? `aegis: deliver execution ${executionId}`;

  try {
    if (!BRANCH_NAME_RE.test(config.branch)) {
      throw new Error(`Invalid branch name: ${config.branch}`);
    }

    const repoRoot = (await exec("git", ["rev-parse", "--show-toplevel"])).trim();

    // Ensure branch exists
    const branches = await exec("git", ["branch", "--list", config.branch]);
    if (!branches.includes(config.branch)) {
      await exec("git", ["checkout", "-b", config.branch]);
    } else {
      await exec("git", ["checkout", config.branch]);
    }

    // Write files
    for (const file of config.files) {
      const fullPath = safePath(repoRoot, file.path);
      const dir = dirname(fullPath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      writeFileSync(fullPath, file.content, "utf8");
      await exec("git", ["add", "--", fullPath]);
    }

    const commitOut = await exec("git", ["commit", "-m", message]);
    const sha = commitOut.split("\n")[0] ?? "";

    const receipt = `git commit: ${sha} on branch ${config.branch} (${config.files.length} file(s))`;
    auditLog?.append("EXECUTION_COMPLETED", executionId, {
      delivery_method: "git",
      branch: config.branch,
      commit: sha,
      file_count: config.files.length,
    });

    return { method: "git", success: true, receipt, deliveredAt: now };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return { method: "git", success: false, receipt: "", deliveredAt: now, error };
  }
}

// ── File Adapter ──

async function deliverFile(
  config: FileDeliveryConfig,
  executionId: string,
  auditLog: AuditLog | undefined
): Promise<DeliveryResult> {
  const now = new Date().toISOString();

  try {
    if (!existsSync(config.outputDir)) mkdirSync(config.outputDir, { recursive: true });

    const written: string[] = [];
    for (const file of config.files) {
      const fullPath = safePath(config.outputDir, file.name);
      writeFileSync(fullPath, file.content, "utf8");
      written.push(fullPath);
    }

    const receipt = `file delivery: ${written.length} file(s) written to ${config.outputDir}`;
    auditLog?.append("EXECUTION_COMPLETED", executionId, {
      delivery_method: "file",
      output_dir: config.outputDir,
      files: written,
    });

    return { method: "file", success: true, receipt, deliveredAt: now };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return { method: "file", success: false, receipt: "", deliveredAt: now, error };
  }
}

// ── Callback Adapter ──

async function deliverCallback(
  config: CallbackDeliveryConfig,
  executionId: string,
  auditLog: AuditLog | undefined,
  doFetch: FetchExecutor
): Promise<DeliveryResult> {
  const now = new Date().toISOString();
  const body = JSON.stringify({ ...config.payload, execution_id: executionId, ts: now });

  const headers: Record<string, string> = { "content-type": "application/json" };
  if (config.secret) {
    const { createHmac } = await import("crypto");
    const sig = createHmac("sha256", config.secret).update(body).digest("hex");
    headers["x-aegis-signature"] = `sha256=${sig}`;
  }

  try {
    const response = await doFetch(config.webhookUrl, { method: "POST", headers, body });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`HTTP ${response.status}: ${text}`);
    }

    const receipt = `callback: POST ${config.webhookUrl} → ${response.status}`;
    auditLog?.append("EXECUTION_COMPLETED", executionId, {
      delivery_method: "callback",
      webhook_url: config.webhookUrl,
      http_status: response.status,
    });

    return { method: "callback", success: true, receipt, deliveredAt: now };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return { method: "callback", success: false, receipt: "", deliveredAt: now, error };
  }
}

// ─── Main dispatch ────────────────────────────────────────────────────────────

export interface DeliveryOptions {
  auditLog?: AuditLog;
  shellExec?: ShellExecutor;
  fetchExec?: FetchExecutor;
}

export async function deliver(
  config: DeliveryConfig,
  executionId: string,
  options: DeliveryOptions = {}
): Promise<DeliveryResult> {
  const { auditLog, shellExec = defaultShellExec, fetchExec = fetch } = options;

  switch (config.method) {
    case "git":
      return deliverGit(config, executionId, auditLog, shellExec);
    case "file":
      return deliverFile(config, executionId, auditLog);
    case "callback":
      return deliverCallback(config, executionId, auditLog, fetchExec);
  }
}
