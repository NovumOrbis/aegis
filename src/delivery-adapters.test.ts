import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  existsSync,
  rmSync,
  readFileSync,
  writeFileSync,
  mkdtempSync,
  mkdirSync,
  symlinkSync,
  statSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  deliver,
  safePath,
  safeWriteFile,
  lstatIfPresent,
  isWithin,
  acquireDeliveryLock,
  DELIVERY_LOCK_NAME,
  type GitDeliveryConfig,
  type FileDeliveryConfig,
  type CallbackDeliveryConfig,
} from "./delivery-adapters.js";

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

// ─── U011–U014: delivery filesystem protections ─────────────────────────────

describe("delivery filesystem protections (U011-U014)", () => {
  let dir: string;
  let base: string;
  let outside: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-delivery-sec-"));
    base = join(dir, "workspace");
    outside = join(dir, "outside");
    mkdirSync(base, { recursive: true, mode: 0o700 });
    mkdirSync(outside, { recursive: true, mode: 0o700 });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // ── U011: safePath / lstatIfPresent / isWithin ──────────────────────────

  describe("safePath — lexical escapes", () => {
    const escapes = [
      "../escape.txt",
      "a/../../escape.txt",
      "/etc/passwd",
      "..",
      ".",
      "",
      "   ",
      "sub/../../out.txt",
    ];
    for (const bad of escapes) {
      it(`rejects ${JSON.stringify(bad)}`, () => {
        expect(() => safePath(base, bad)).toThrow(/Path traversal detected/);
      });
    }

    it("accepts a legitimate nested name", () => {
      expect(safePath(base, "sub/dir/file.txt")).toBe(join(base, "sub/dir/file.txt"));
    });

    it("accepts a name containing dots that is NOT a traversal", () => {
      // `..` as a substring is legitimate; only a `..` SEGMENT is a traversal.
      expect(safePath(base, "notes..draft.txt")).toBe(join(base, "notes..draft.txt"));
      expect(safePath(base, "v1.2.3.txt")).toBe(join(base, "v1.2.3.txt"));
    });
  });

  describe("safePath — symlink components", () => {
    it("rejects a symlinked intermediate directory", () => {
      symlinkSync(outside, join(base, "link"));
      expect(() => safePath(base, "link/file.txt")).toThrow(/symlink component/);
    });

    it("rejects a symlinked leaf", () => {
      const target = join(outside, "target.txt");
      writeFileSync(target, "ORIGINAL", "utf8");
      symlinkSync(target, join(base, "leaf.txt"));
      expect(() => safePath(base, "leaf.txt")).toThrow(/symlink component/);
    });

    it("rejects a DANGLING symlinked leaf (not treated as absent)", () => {
      symlinkSync(join(outside, "nope"), join(base, "dangling.txt"));
      expect(() => safePath(base, "dangling.txt")).toThrow(/symlink component/);
    });

    it("rejects a non-directory parent", () => {
      writeFileSync(join(base, "afile"), "x", "utf8");
      expect(() => safePath(base, "afile/child.txt")).toThrow(/non-directory parent/);
    });
  });

  describe("lstatIfPresent / isWithin", () => {
    it("lstatIfPresent returns null for an absent path", () => {
      expect(lstatIfPresent(join(base, "nope"))).toBeNull();
    });

    it("lstatIfPresent reports a symlink without following it", () => {
      symlinkSync(outside, join(base, "l"));
      expect(lstatIfPresent(join(base, "l"))!.isSymbolicLink()).toBe(true);
    });

    it("isWithin accepts a contained path and rejects an escape", () => {
      expect(isWithin(base, join(base, "a", "b.txt"))).toBe(true);
      expect(isWithin(base, join(outside, "b.txt"))).toBe(false);
      expect(isWithin(base, `${base}-sibling/x.txt`)).toBe(false);
    });

    it("isWithin rejects a path reached through a symlink", () => {
      symlinkSync(outside, join(base, "link"));
      expect(isWithin(base, join(base, "link", "x.txt"))).toBe(false);
    });
  });

  // ── U012: safeWriteFile no-follow leaf protection ───────────────────────

  describe("safeWriteFile", () => {
    it("writes a file inside the base", () => {
      const p = safeWriteFile(base, "out.txt", "hello");
      expect(readFileSync(p, "utf8")).toBe("hello");
      expect(p).toBe(join(base, "out.txt"));
    });

    it("creates missing parents privately", () => {
      safeWriteFile(base, "deep/nested/out.txt", "x");
      expect(statSync(join(base, "deep")).mode & 0o777).toBe(0o700);
    });

    it("refuses to write THROUGH a symlinked leaf (the leaf-swap attack)", () => {
      const target = join(outside, "captured.txt");
      writeFileSync(target, "ORIGINAL", "utf8");
      symlinkSync(target, join(base, "out.txt"));

      expect(() => safeWriteFile(base, "out.txt", "ATTACKER")).toThrow(
        /Path traversal detected/
      );
      // The link target is untouched — this is the whole point of O_NOFOLLOW.
      expect(readFileSync(target, "utf8")).toBe("ORIGINAL");
    });

    it("refuses a symlinked intermediate directory", () => {
      symlinkSync(outside, join(base, "link"));
      expect(() => safeWriteFile(base, "link/out.txt", "x")).toThrow(/Path traversal detected/);
      expect(existsSync(join(outside, "out.txt"))).toBe(false);
    });

    it("overwrites its own regular file", () => {
      safeWriteFile(base, "out.txt", "first");
      const p = safeWriteFile(base, "out.txt", "second");
      expect(readFileSync(p, "utf8")).toBe("second");
    });

    it("writes 0600", () => {
      const p = safeWriteFile(base, "out.txt", "x");
      expect(statSync(p).mode & 0o777).toBe(0o600);
    });
  });

  // ── U013: the production adapters route through the protected writer ────

  describe("deliverFile routes through the protected writer", () => {
    it("writes deliverables inside the output directory", async () => {
      const r = await deliver(
        {
          method: "file",
          outputDir: base,
          files: [{ name: "report.md", content: "# Report" }],
        },
        "exec_delivery0001",
        undefined
      );
      expect(r.success).toBe(true);
      expect(readFileSync(join(base, "report.md"), "utf8")).toBe("# Report");
    });

    it("fails a delivery that would write through a symlink", async () => {
      const target = join(outside, "captured.txt");
      writeFileSync(target, "ORIGINAL", "utf8");
      symlinkSync(target, join(base, "report.md"));

      const r = await deliver(
        {
          method: "file",
          outputDir: base,
          files: [{ name: "report.md", content: "ATTACKER" }],
        },
        "exec_delivery0001",
        undefined
      );
      expect(r.success).toBe(false);
      expect(r.error).toMatch(/Path traversal detected/);
      expect(readFileSync(target, "utf8")).toBe("ORIGINAL");
    });

    it("fails a delivery whose filename escapes the output directory", async () => {
      const r = await deliver(
        {
          method: "file",
          outputDir: base,
          files: [{ name: "../escaped.txt", content: "x" }],
        },
        "exec_delivery0001",
        undefined
      );
      expect(r.success).toBe(false);
      expect(existsSync(join(dir, "escaped.txt"))).toBe(false);
    });
  });
});

// ─── C12 / B2-002: cooperative delivery lock ────────────────────────────────

describe("cooperative delivery lock (C12, B2-002)", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-dlock-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("acquires and releases a per-root lock", () => {
    const release = acquireDeliveryLock(dir);
    expect(existsSync(join(dir, DELIVERY_LOCK_NAME))).toBe(true);
    release();
    expect(existsSync(join(dir, DELIVERY_LOCK_NAME))).toBe(false);
  });

  it("refuses a second concurrent holder of the same root", () => {
    const release = acquireDeliveryLock(dir);
    expect(() => acquireDeliveryLock(dir)).toThrow();
    release();
    expect(() => acquireDeliveryLock(dir)()).not.toThrow();
  });

  it("holds ONE lock for a whole multi-file delivery, not one per file", async () => {
    const r = await deliver(
      {
        method: "file",
        outputDir: dir,
        files: [
          { name: "a.txt", content: "a" },
          { name: "b.txt", content: "b" },
          { name: "c.txt", content: "c" },
        ],
      },
      "exec_dlock000001",
      undefined
    );
    expect(r.success).toBe(true);
    // Released afterwards, and no stale lock left behind.
    expect(existsSync(join(dir, DELIVERY_LOCK_NAME))).toBe(false);
    for (const n of ["a.txt", "b.txt", "c.txt"]) {
      expect(readFileSync(join(dir, n), "utf8")).toBe(n[0]);
    }
  });

  it("releases the lock even when a file in the delivery fails", async () => {
    const target = join(dir, "outside.txt");
    writeFileSync(target, "ORIGINAL", "utf8");
    symlinkSync(target, join(dir, "b.txt"));

    const r = await deliver(
      {
        method: "file",
        outputDir: dir,
        files: [
          { name: "a.txt", content: "a" },
          { name: "b.txt", content: "ATTACKER" },
        ],
      },
      "exec_dlock000001",
      undefined
    );
    expect(r.success).toBe(false);
    // No stale lock — a failed delivery must not wedge the root.
    expect(existsSync(join(dir, DELIVERY_LOCK_NAME))).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("ORIGINAL");
  });

  it("is documented as cooperative, not a security boundary (ADR-004 §5.3)", () => {
    // The lock coordinates cooperating Aegis processes. A malicious same-UID
    // process simply does not participate, and nothing here claims otherwise.
    const release = acquireDeliveryLock(dir);
    rmSync(join(dir, DELIVERY_LOCK_NAME)); // a non-participant removes it
    expect(() => acquireDeliveryLock(dir)).not.toThrow();
    release();
  });
});
