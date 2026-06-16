import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, rmSync, readFileSync } from "fs";
import { join } from "path";
import { deliver, type GitDeliveryConfig, type FileDeliveryConfig, type CallbackDeliveryConfig } from "./delivery-adapters.js";

const OUTPUT_DIR = ".aegis/test-delivery-output";
const EXEC_ID = "exec_delivery_test";

function cleanup() {
  if (existsSync(OUTPUT_DIR)) rmSync(OUTPUT_DIR, { recursive: true });
}

beforeEach(cleanup);
afterEach(cleanup);

// ─── File Adapter ─────────────────────────────────────────────────────────────

describe("deliver — file", () => {
  const config: FileDeliveryConfig = {
    method: "file",
    outputDir: OUTPUT_DIR,
    files: [
      { name: "report.md", content: "# Report\nAll tasks completed." },
      { name: "summary.txt", content: "Delivery complete." },
    ],
  };

  it("writes files to output directory", async () => {
    const result = await deliver(config, EXEC_ID);
    expect(result.success).toBe(true);
    expect(existsSync(join(OUTPUT_DIR, "report.md"))).toBe(true);
    expect(existsSync(join(OUTPUT_DIR, "summary.txt"))).toBe(true);
  });

  it("preserves file content", async () => {
    await deliver(config, EXEC_ID);
    const content = readFileSync(join(OUTPUT_DIR, "report.md"), "utf8");
    expect(content).toContain("All tasks completed.");
  });

  it("returns method=file in result", async () => {
    const result = await deliver(config, EXEC_ID);
    expect(result.method).toBe("file");
  });

  it("includes receipt string", async () => {
    const result = await deliver(config, EXEC_ID);
    expect(result.receipt).toContain(OUTPUT_DIR);
    expect(result.receipt).toContain("2 file");
  });

  it("creates directory if it doesn't exist", async () => {
    const nested: FileDeliveryConfig = {
      ...config,
      outputDir: join(OUTPUT_DIR, "nested", "deep"),
    };
    const result = await deliver(nested, EXEC_ID);
    expect(result.success).toBe(true);
  });

  it("sets deliveredAt timestamp", async () => {
    const result = await deliver(config, EXEC_ID);
    expect(result.deliveredAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("calls auditLog.append on success", async () => {
    const events: string[] = [];
    const mockLog = { append: (e: string) => { events.push(e); return {}; } };
    await deliver(config, EXEC_ID, {
      auditLog: mockLog as unknown as import("./audit-log.js").AuditLog,
    });
    expect(events).toContain("EXECUTION_COMPLETED");
  });

  // ─── F1: path traversal ───────────────────────────────────────────────

  it("rejects a filename containing ../ path traversal", async () => {
    const malicious: FileDeliveryConfig = {
      method: "file",
      outputDir: OUTPUT_DIR,
      files: [{ name: "../../../etc/passwd", content: "pwned" }],
    };
    const result = await deliver(malicious, EXEC_ID);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/path traversal/i);
  });

  it("rejects an absolute path as filename", async () => {
    const malicious: FileDeliveryConfig = {
      method: "file",
      outputDir: OUTPUT_DIR,
      files: [{ name: "/absolute/path", content: "pwned" }],
    };
    const result = await deliver(malicious, EXEC_ID);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/path traversal/i);
  });
});

// ─── Callback Adapter ─────────────────────────────────────────────────────────

describe("deliver — callback", () => {
  it("sends POST request to webhook URL", async () => {
    let capturedMethod = "";
    let capturedBody = "";
    const mockFetch: typeof fetch = async (url, init) => {
      capturedMethod = init?.method ?? "";
      capturedBody = init?.body as string ?? "";
      return { ok: true, status: 200 } as Response;
    };

    const config: CallbackDeliveryConfig = {
      method: "callback",
      webhookUrl: "https://example.com/webhook",
      payload: { status: "complete", nodeCount: 3 },
    };

    const result = await deliver(config, EXEC_ID, { fetchExec: mockFetch });
    expect(result.success).toBe(true);
    expect(capturedMethod).toBe("POST");
    const body = JSON.parse(capturedBody);
    expect(body.execution_id).toBe(EXEC_ID);
    expect(body.status).toBe("complete");
  });

  it("includes HMAC signature when secret provided", async () => {
    let capturedHeaders: Record<string, string> = {};
    const mockFetch: typeof fetch = async (url, init) => {
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      return { ok: true, status: 200 } as Response;
    };

    const config: CallbackDeliveryConfig = {
      method: "callback",
      webhookUrl: "https://example.com/webhook",
      payload: { status: "complete" },
      secret: "my-secret",
    };

    await deliver(config, EXEC_ID, { fetchExec: mockFetch });
    expect(capturedHeaders["x-aegis-signature"]).toMatch(/^sha256=[0-9a-f]+$/);
  });

  it("returns failure result on HTTP error", async () => {
    const mockFetch: typeof fetch = async () => ({
      ok: false,
      status: 500,
      text: async () => "Internal Server Error",
    }) as unknown as Response;

    const config: CallbackDeliveryConfig = {
      method: "callback",
      webhookUrl: "https://example.com/webhook",
      payload: {},
    };

    const result = await deliver(config, EXEC_ID, { fetchExec: mockFetch });
    expect(result.success).toBe(false);
    expect(result.error).toContain("500");
  });

  it("returns failure result on network error", async () => {
    const mockFetch: typeof fetch = async () => {
      throw new Error("Network unreachable");
    };

    const config: CallbackDeliveryConfig = {
      method: "callback",
      webhookUrl: "https://example.com/webhook",
      payload: {},
    };

    const result = await deliver(config, EXEC_ID, { fetchExec: mockFetch });
    expect(result.success).toBe(false);
    expect(result.error).toContain("Network unreachable");
  });

  it("includes receipt with URL and status", async () => {
    const mockFetch: typeof fetch = async () => ({ ok: true, status: 201 }) as Response;

    const config: CallbackDeliveryConfig = {
      method: "callback",
      webhookUrl: "https://example.com/webhook",
      payload: {},
    };

    const result = await deliver(config, EXEC_ID, { fetchExec: mockFetch });
    expect(result.receipt).toContain("example.com");
    expect(result.receipt).toContain("201");
  });
});

// ─── Git Adapter ──────────────────────────────────────────────────────────────

describe("deliver — git", () => {
  it("calls git commands in correct order", async () => {
    const calls: string[] = [];
    const mockExec = async (cmd: string, args: string[]) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (args[0] === "branch") return "";
      if (args[0] === "commit") return "abc123 aegis: deliver\n2 files changed";
      return "";
    };

    const config: GitDeliveryConfig = {
      method: "git",
      branch: "aegis/delivery",
      files: [{ path: join(OUTPUT_DIR, "out.txt"), content: "output" }],
    };

    await deliver(config, EXEC_ID, { shellExec: mockExec });

    expect(calls.some(c => c.includes("branch"))).toBe(true);
    expect(calls.some(c => c.includes("add"))).toBe(true);
    expect(calls.some(c => c.includes("commit"))).toBe(true);
  });

  it("returns failure result on git error", async () => {
    const mockExec = async () => { throw new Error("not a git repo"); };

    const config: GitDeliveryConfig = {
      method: "git",
      branch: "main",
      files: [{ path: join(OUTPUT_DIR, "out.txt"), content: "output" }],
    };

    const result = await deliver(config, EXEC_ID, { shellExec: mockExec });
    expect(result.success).toBe(false);
    expect(result.error).toContain("not a git repo");
  });

  it("uses default commit message when not provided", async () => {
    const commitMessages: string[] = [];
    const mockExec = async (cmd: string, args: string[]) => {
      if (args[0] === "commit") {
        const mIdx = args.indexOf("-m");
        if (mIdx >= 0) commitMessages.push(args[mIdx + 1] ?? "");
        return "abc123 msg\n";
      }
      if (args[0] === "branch") return "";
      return "";
    };

    const config: GitDeliveryConfig = {
      method: "git",
      branch: "main",
      files: [{ path: join(OUTPUT_DIR, "out.txt"), content: "content" }],
    };

    await deliver(config, EXEC_ID, { shellExec: mockExec });
    expect(commitMessages[0]).toContain(EXEC_ID);
  });

  it("uses custom commit message when provided", async () => {
    const commitMessages: string[] = [];
    const mockExec = async (cmd: string, args: string[]) => {
      if (args[0] === "commit") {
        const mIdx = args.indexOf("-m");
        if (mIdx >= 0) commitMessages.push(args[mIdx + 1] ?? "");
        return "abc123 msg\n";
      }
      if (args[0] === "branch") return "";
      return "";
    };

    const config: GitDeliveryConfig = {
      method: "git",
      branch: "main",
      commitMessage: "feat: my custom commit",
      files: [{ path: join(OUTPUT_DIR, "out.txt"), content: "content" }],
    };

    await deliver(config, EXEC_ID, { shellExec: mockExec });
    expect(commitMessages[0]).toBe("feat: my custom commit");
  });

  // ─── F2: path traversal / command injection ────────────────────────────

  it("rejects a file path that escapes the repo root", async () => {
    const mockExec = async (cmd: string, args: string[]) => {
      if (args[0] === "rev-parse") return "/repo/root";
      if (args[0] === "branch") return "";
      if (args[0] === "commit") return "abc123 msg\n";
      return "";
    };

    const config: GitDeliveryConfig = {
      method: "git",
      branch: "main",
      files: [{ path: "../../outside/repo/evil.txt", content: "pwned" }],
    };

    const result = await deliver(config, EXEC_ID, { shellExec: mockExec });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/path traversal/i);
  });

  it("rejects a branch name containing shell metacharacters", async () => {
    const mockExec = async (cmd: string, args: string[]) => {
      if (args[0] === "rev-parse") return "/repo/root";
      if (args[0] === "branch") return "";
      if (args[0] === "commit") return "abc123 msg\n";
      return "";
    };

    const config: GitDeliveryConfig = {
      method: "git",
      branch: "main; rm -rf /",
      files: [{ path: join(OUTPUT_DIR, "out.txt"), content: "content" }],
    };

    const result = await deliver(config, EXEC_ID, { shellExec: mockExec });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/invalid branch name/i);
  });
});
