/**
 * Tests for the local executor identity substrate (PKG-C2).
 *
 * EI1-x: descriptor capture and determinism
 * EI2-x: canonical absolute-path resolution (bare / relative / absolute / symlink)
 * EI3-x: fail-closed capture (missing, non-file, unresolvable)
 * EI4-x: verification MATCH and mismatch classes
 * EI5-x: approved-environment boundary (no secret values as identity material)
 * EI6-x: serialization determinism and authoritative/diagnostic separation
 * EI7-x: R4-LOCAL — what the substrate does and does not prove
 *
 * Every fixture is a controlled temporary file. No system binary is read for
 * identity and none is ever mutated.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHash } from "crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { delimiter, join } from "path";
import {
  ExecutorIdentityError,
  canonicalExecutorIdentityMaterial,
  captureApprovedEnv,
  currentPlatformToken,
  resolveApprovedEnv,
  resolveLocalExecutorIdentity,
  serializeExecutorIdentity,
  validateExecutorIdentity,
  verifyLocalExecutorIdentity,
  type LocalExecutorIdentity,
} from "./executor-identity.js";

let tmpRoot: string;
let binDir: string;
const FIXED_NOW = (): Date => new Date("2026-08-10T00:00:00.000Z");

/** Write an executable fixture and return its canonical path. */
function writeExecutable(name: string, body: string, dir = binDir): string {
  const path = join(dir, name);
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return realpathSync(path);
}

function captureFixture(command: string, extra: Record<string, unknown> = {}): LocalExecutorIdentity {
  return resolveLocalExecutorIdentity({
    command,
    env: { PATH: binDir },
    now: FIXED_NOW,
    ...extra,
  });
}

beforeEach(() => {
  tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), "aegis-execid-")));
  binDir = join(tmpRoot, "bin");
  mkdirSync(binDir, { recursive: true });
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

// ─── EI1: capture and determinism ────────────────────────────────────────────

describe("EI1 — descriptor capture", () => {
  it("EI1-1 captures every authoritative field from the resolved object", () => {
    // Deliberately not a `#!` script: since HD-B2-4 a script is not an
    // authorized executor class and capture refuses it (C9).
    const body = "tool-a direct image\n";
    const path = writeExecutable("tool-a", body);

    const id = captureFixture("tool-a");

    expect(id.kind).toBe("local_cli");
    expect(id.resolvedPath).toBe(path);
    expect(id.contentSha256).toBe(createHash("sha256").update(body).digest("hex"));
    expect(id.sizeBytes).toBe(Buffer.byteLength(body));
    expect(id.platform).toBe(currentPlatformToken());
    expect(id.approvedEnv).toEqual({ values: {}, secretNames: [] });
  });

  it("EI1-2 records requestedCommand and resolvedAt as diagnostics", () => {
    writeExecutable("tool-a", "x");
    const id = captureFixture("tool-a");
    expect(id.requestedCommand).toBe("tool-a");
    expect(id.resolvedAt).toBe("2026-08-10T00:00:00.000Z");
  });

  it("EI1-3 is deterministic: two captures of an unchanged executable agree on all authoritative fields", () => {
    writeExecutable("tool-a", "stable bytes");
    const a = captureFixture("tool-a");
    const b = captureFixture("tool-a");
    expect(canonicalExecutorIdentityMaterial(a)).toEqual(canonicalExecutorIdentityMaterial(b));
  });

  it("EI1-4 different bytes at the same name produce a different digest", () => {
    writeExecutable("tool-a", "one");
    const first = captureFixture("tool-a");
    writeExecutable("tool-a", "two");
    const second = captureFixture("tool-a");
    expect(second.resolvedPath).toBe(first.resolvedPath);
    expect(second.contentSha256).not.toBe(first.contentSha256);
  });

  it("EI1-5 hashes a multi-chunk file correctly", () => {
    const body = "z".repeat(200 * 1024);
    writeExecutable("big", body);
    const id = captureFixture("big");
    expect(id.contentSha256).toBe(createHash("sha256").update(body).digest("hex"));
    expect(id.sizeBytes).toBe(body.length);
  });

  it("EI1-6 records an empty executable without special-casing it", () => {
    writeExecutable("empty", "");
    const id = captureFixture("empty");
    expect(id.sizeBytes).toBe(0);
    expect(id.contentSha256).toBe(createHash("sha256").update("").digest("hex"));
  });

  it("EI1-7 carries approvedArgv0 only when supplied", () => {
    writeExecutable("tool-a", "x");
    expect(captureFixture("tool-a").approvedArgv0).toBeUndefined();
    expect(captureFixture("tool-a", { argv0: "claude" }).approvedArgv0).toBe("claude");
  });
});

// ─── EI2: resolution ─────────────────────────────────────────────────────────

describe("EI2 — canonical absolute-path resolution", () => {
  it("EI2-1 resolves a bare command name via PATH to an absolute path", () => {
    const path = writeExecutable("tool-a", "x");
    const id = captureFixture("tool-a");
    expect(id.resolvedPath).toBe(path);
    expect(id.resolvedPath.startsWith("/")).toBe(true);
  });

  it("EI2-2 never stores a bare name or relative path as identity", () => {
    writeExecutable("tool-a", "x");
    const viaRelative = resolveLocalExecutorIdentity({
      command: join("bin", "tool-a"),
      cwd: tmpRoot,
      now: FIXED_NOW,
    });
    expect(viaRelative.resolvedPath).toBe(join(binDir, "tool-a"));
    expect(viaRelative.requestedCommand).toBe(join("bin", "tool-a"));
  });

  it("EI2-3 accepts an absolute path directly", () => {
    const path = writeExecutable("tool-a", "x");
    const id = resolveLocalExecutorIdentity({ command: path, now: FIXED_NOW });
    expect(id.resolvedPath).toBe(path);
  });

  it("EI2-4 resolves a symlink to its target — the target is the approved object", () => {
    const target = writeExecutable("real-tool", "real bytes");
    symlinkSync(target, join(binDir, "linked"));
    const id = resolveLocalExecutorIdentity({
      command: join(binDir, "linked"),
      now: FIXED_NOW,
    });
    expect(id.resolvedPath).toBe(target);
  });

  it("EI2-5 picks the first PATH entry that holds an executable file, deterministically", () => {
    const second = join(tmpRoot, "bin2");
    mkdirSync(second);
    const first = writeExecutable("dup", "first");
    writeExecutable("dup", "second", second);
    const id = resolveLocalExecutorIdentity({
      command: "dup",
      env: { PATH: [binDir, second].join(delimiter) },
      now: FIXED_NOW,
    });
    expect(id.resolvedPath).toBe(first);
    expect(id.contentSha256).toBe(createHash("sha256").update("first").digest("hex"));
  });

  it("EI2-6 skips relative and empty PATH entries", () => {
    const path = writeExecutable("tool-a", "x");
    const id = resolveLocalExecutorIdentity({
      command: "tool-a",
      env: { PATH: ["", ".", "relative/dir", binDir].join(delimiter) },
      cwd: tmpRoot,
      now: FIXED_NOW,
    });
    expect(id.resolvedPath).toBe(path);
  });

  it("EI2-7 ignores a non-executable file when searching PATH", () => {
    writeFileSync(join(binDir, "tool-a"), "not executable");
    chmodSync(join(binDir, "tool-a"), 0o644);
    const second = join(tmpRoot, "bin2");
    mkdirSync(second);
    const real = writeExecutable("tool-a", "executable", second);
    const id = resolveLocalExecutorIdentity({
      command: "tool-a",
      env: { PATH: [binDir, second].join(delimiter) },
      now: FIXED_NOW,
    });
    expect(id.resolvedPath).toBe(real);
  });
});

// ─── EI3: fail-closed capture ────────────────────────────────────────────────

describe("EI3 — capture fails closed", () => {
  it("EI3-1 an unresolvable bare command throws COMMAND_UNRESOLVABLE", () => {
    try {
      captureFixture("does-not-exist");
      expect.unreachable("capture should have failed");
    } catch (err) {
      expect(err).toBeInstanceOf(ExecutorIdentityError);
      expect((err as ExecutorIdentityError).code).toBe("COMMAND_UNRESOLVABLE");
    }
  });

  it("EI3-2 a missing absolute path throws MISSING_OR_UNRESOLVABLE", () => {
    try {
      resolveLocalExecutorIdentity({ command: join(binDir, "absent"), now: FIXED_NOW });
      expect.unreachable("capture should have failed");
    } catch (err) {
      expect((err as ExecutorIdentityError).code).toBe("MISSING_OR_UNRESOLVABLE");
    }
  });

  it("EI3-3 a directory target throws NOT_REGULAR_FILE", () => {
    const dir = join(tmpRoot, "adir");
    mkdirSync(dir);
    try {
      resolveLocalExecutorIdentity({ command: dir, now: FIXED_NOW });
      expect.unreachable("capture should have failed");
    } catch (err) {
      expect((err as ExecutorIdentityError).code).toBe("NOT_REGULAR_FILE");
    }
  });

  it("EI3-4 an empty command throws COMMAND_UNRESOLVABLE", () => {
    for (const command of ["", "   "]) {
      try {
        resolveLocalExecutorIdentity({ command, now: FIXED_NOW });
        expect.unreachable("capture should have failed");
      } catch (err) {
        expect((err as ExecutorIdentityError).code).toBe("COMMAND_UNRESOLVABLE");
      }
    }
  });

  it("EI3-5 a dangling symlink throws MISSING_OR_UNRESOLVABLE", () => {
    symlinkSync(join(binDir, "gone"), join(binDir, "dangling"));
    try {
      resolveLocalExecutorIdentity({ command: join(binDir, "dangling"), now: FIXED_NOW });
      expect.unreachable("capture should have failed");
    } catch (err) {
      expect((err as ExecutorIdentityError).code).toBe("MISSING_OR_UNRESOLVABLE");
    }
  });
});

// ─── EI4: verification ───────────────────────────────────────────────────────

describe("EI4 — fail-closed verification", () => {
  it("EI4-1 unchanged executable verifies MATCH, repeatably", () => {
    writeExecutable("tool-a", "stable");
    const id = captureFixture("tool-a");
    for (const _ of [0, 1, 2]) {
      const result = verifyLocalExecutorIdentity(id);
      expect(result.ok).toBe(true);
      expect(result.code).toBe("MATCH");
    }
  });

  it("EI4-2 same path, different bytes of the same length → CONTENT_MISMATCH", () => {
    writeExecutable("tool-a", "aaaa");
    const id = captureFixture("tool-a");
    writeExecutable("tool-a", "bbbb");
    const result = verifyLocalExecutorIdentity(id);
    expect(result.ok).toBe(false);
    expect(result.code).toBe("CONTENT_MISMATCH");
  });

  it("EI4-3 same path, different length → SIZE_MISMATCH before content", () => {
    writeExecutable("tool-a", "aaaa");
    const id = captureFixture("tool-a");
    writeExecutable("tool-a", "aaaaaaaa");
    const result = verifyLocalExecutorIdentity(id);
    expect(result.code).toBe("SIZE_MISMATCH");
  });

  it("EI4-4 deleted executable → MISSING_OR_UNRESOLVABLE", () => {
    writeExecutable("tool-a", "x");
    const id = captureFixture("tool-a");
    rmSync(id.resolvedPath);
    expect(verifyLocalExecutorIdentity(id).code).toBe("MISSING_OR_UNRESOLVABLE");
  });

  it("EI4-5 deleted and recreated with different bytes → CONTENT_MISMATCH", () => {
    writeExecutable("tool-a", "original");
    const id = captureFixture("tool-a");
    rmSync(id.resolvedPath);
    writeExecutable("tool-a", "imposter");
    expect(verifyLocalExecutorIdentity(id).code).toBe("CONTENT_MISMATCH");
  });

  it("EI4-6 approved path replaced by a symlink → PATH_MISMATCH", () => {
    writeExecutable("tool-a", "original");
    const id = captureFixture("tool-a");
    const elsewhere = writeExecutable("elsewhere", "other", tmpRoot);
    rmSync(id.resolvedPath);
    symlinkSync(elsewhere, id.resolvedPath);
    expect(verifyLocalExecutorIdentity(id).code).toBe("PATH_MISMATCH");
  });

  it("EI4-7 approved path replaced by a directory → NOT_REGULAR_FILE", () => {
    writeExecutable("tool-a", "original");
    const id = captureFixture("tool-a");
    rmSync(id.resolvedPath);
    mkdirSync(id.resolvedPath);
    expect(verifyLocalExecutorIdentity(id).code).toBe("NOT_REGULAR_FILE");
  });

  it("EI4-8 a descriptor captured on another platform → PLATFORM_MISMATCH", () => {
    writeExecutable("tool-a", "x");
    const id = captureFixture("tool-a");
    const foreign = { ...id, platform: "someos-somearch" };
    const result = verifyLocalExecutorIdentity(foreign);
    expect(result.code).toBe("PLATFORM_MISMATCH");
    expect(result.ok).toBe(false);
  });

  it("EI4-9 identical bytes at a different approved path → MISSING_OR_UNRESOLVABLE", () => {
    writeExecutable("tool-a", "same bytes");
    const id = captureFixture("tool-a");
    // Same content, but the approved path names an object that is not there.
    const moved = { ...id, resolvedPath: join(binDir, "tool-b") };
    expect(verifyLocalExecutorIdentity(moved).code).toBe("MISSING_OR_UNRESOLVABLE");
  });

  it("EI4-10 content alone is not sufficient: a same-content twin at another path is a distinct identity", () => {
    const a = writeExecutable("tool-a", "twin");
    const b = writeExecutable("tool-b", "twin");
    const idA = captureFixture("tool-a");
    const idB = captureFixture("tool-b");
    expect(idA.contentSha256).toBe(idB.contentSha256);
    expect(a).not.toBe(b);
    expect(canonicalExecutorIdentityMaterial(idA)).not.toEqual(canonicalExecutorIdentityMaterial(idB));
  });

  it("EI4-11 malformed descriptors are rejected, never defaulted", () => {
    writeExecutable("tool-a", "x");
    const id = captureFixture("tool-a");
    const cases: unknown[] = [
      undefined,
      null,
      {},
      { ...id, kind: "remote_api" },
      { ...id, resolvedPath: "relative/path" },
      { ...id, contentSha256: "not-a-digest" },
      { ...id, sizeBytes: -1 },
      { ...id, platform: "" },
      { ...id, approvedEnv: undefined },
      { ...id, approvedEnv: { values: {}, secretNames: [1] } },
    ];
    for (const raw of cases) {
      const result = verifyLocalExecutorIdentity(raw);
      expect(result.ok).toBe(false);
      expect(result.code).toBe("DESCRIPTOR_MALFORMED");
    }
  });

  it("EI4-12 environment expectation mismatch → ENVIRONMENT_MISMATCH", () => {
    writeExecutable("tool-a", "x");
    const id = captureFixture("tool-a", {
      approvedEnv: { values: { PATH: "/usr/bin" }, secretNames: ["ANTHROPIC_API_KEY"] },
    });
    expect(
      verifyLocalExecutorIdentity(id, { expectedEnv: captureApprovedEnv({ values: { PATH: "/opt/bin" } }) }).code
    ).toBe("ENVIRONMENT_MISMATCH");
    expect(
      verifyLocalExecutorIdentity(id, {
        expectedEnv: captureApprovedEnv({ values: { PATH: "/usr/bin" }, secretNames: [] }),
      }).code
    ).toBe("ENVIRONMENT_MISMATCH");
    expect(
      verifyLocalExecutorIdentity(id, {
        expectedEnv: captureApprovedEnv({ values: { PATH: "/usr/bin" }, secretNames: ["ANTHROPIC_API_KEY"] }),
      }).ok
    ).toBe(true);
  });

  it("EI4-13 every failure carries a structured code and a timestamp, never a bare boolean", () => {
    writeExecutable("tool-a", "x");
    const id = captureFixture("tool-a");
    rmSync(id.resolvedPath);
    const result = verifyLocalExecutorIdentity(id);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(typeof result.code).toBe("string");
      expect(result.reason.length).toBeGreaterThan(0);
      expect(result.verifiedAt).toMatch(/^\d{4}-/);
    }
  });
});

// ─── EI5: environment boundary ───────────────────────────────────────────────

describe("EI5 — approved environment boundary", () => {
  it("EI5-1 secret-bearing variables must be bound by name, not by value", () => {
    for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "MY_SECRET", "DB_PASSWORD"]) {
      expect(() => captureApprovedEnv({ values: { [name]: "s3cr3t" } })).toThrowError(ExecutorIdentityError);
    }
    expect(captureApprovedEnv({ secretNames: ["ANTHROPIC_API_KEY"] })).toEqual({
      values: {},
      secretNames: ["ANTHROPIC_API_KEY"],
    });
  });

  it("EI5-2 a captured descriptor never contains a secret value", () => {
    writeExecutable("tool-a", "x");
    const id = captureFixture("tool-a", { approvedEnv: { secretNames: ["ANTHROPIC_API_KEY"] } });
    const serialized = serializeExecutorIdentity(id);
    expect(serialized).toContain("ANTHROPIC_API_KEY");
    expect(JSON.stringify(canonicalExecutorIdentityMaterial(id))).not.toContain("s3cr3t");
    expect(serialized).not.toContain("s3cr3t");
  });

  it("EI5-3 resolveApprovedEnv reads secrets at call time and never stores them", () => {
    const binding = captureApprovedEnv({
      values: { PATH: "/usr/bin" },
      secretNames: ["ANTHROPIC_API_KEY"],
    });
    const env = resolveApprovedEnv(binding, { ANTHROPIC_API_KEY: "s3cr3t", OTHER: "leaked" });
    expect(env).toEqual({ PATH: "/usr/bin", ANTHROPIC_API_KEY: "s3cr3t" });
    expect(JSON.stringify(binding)).not.toContain("s3cr3t");
  });

  it("EI5-4 a missing declared secret fails closed and does not echo any value", () => {
    const binding = captureApprovedEnv({ secretNames: ["ANTHROPIC_API_KEY"] });
    try {
      resolveApprovedEnv(binding, {});
      expect.unreachable("should have failed closed");
    } catch (err) {
      expect((err as ExecutorIdentityError).code).toBe("ENVIRONMENT_MISMATCH");
      expect((err as Error).message).toContain("ANTHROPIC_API_KEY");
      expect((err as Error).message).not.toContain("s3cr3t");
    }
  });

  it("EI5-5 invalid or duplicated names fail closed", () => {
    expect(() => captureApprovedEnv({ values: { "BAD-NAME": "v" } })).toThrowError(ExecutorIdentityError);
    expect(() => captureApprovedEnv({ secretNames: ["1BAD"] })).toThrowError(ExecutorIdentityError);
    expect(() => captureApprovedEnv({ secretNames: ["A", "A"] })).toThrowError(ExecutorIdentityError);
    expect(() =>
      captureApprovedEnv({ values: { PATH: "/usr/bin" }, secretNames: ["PATH"] })
    ).toThrowError(ExecutorIdentityError);
  });

  it("EI5-6 the binding is stored sorted, so capture order does not change identity", () => {
    const a = captureApprovedEnv({ values: { B: "2", A: "1" }, secretNames: ["Z_TOKEN", "A_TOKEN"] });
    const b = captureApprovedEnv({ values: { A: "1", B: "2" }, secretNames: ["A_TOKEN", "Z_TOKEN"] });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(a.secretNames).toEqual(["A_TOKEN", "Z_TOKEN"]);
  });

  it("EI5-7 a descriptor carrying a secret value by value is malformed", () => {
    writeExecutable("tool-a", "x");
    const id = captureFixture("tool-a");
    const tampered = {
      ...id,
      approvedEnv: { values: { ANTHROPIC_API_KEY: "s3cr3t" }, secretNames: [] },
    };
    const result = verifyLocalExecutorIdentity(tampered);
    expect(result.code).toBe("DESCRIPTOR_MALFORMED");
    if (!result.ok) expect(result.reason).not.toContain("s3cr3t");
  });
});

// ─── EI6: serialization ──────────────────────────────────────────────────────

describe("EI6 — canonical representation", () => {
  it("EI6-1 serialization is byte-identical for two captures of an unchanged executable", () => {
    writeExecutable("tool-a", "stable");
    expect(serializeExecutorIdentity(captureFixture("tool-a"))).toBe(
      serializeExecutorIdentity(captureFixture("tool-a"))
    );
  });

  it("EI6-2 canonical material excludes diagnostic and non-authoritative fields", () => {
    writeExecutable("tool-a", "x");
    const id = captureFixture("tool-a");
    const material = canonicalExecutorIdentityMaterial(id);
    expect(Object.keys(material).sort()).toEqual([
      "approvedArgv0",
      "approvedEnv",
      "contentSha256",
      "kind",
      "platform",
      "resolvedPath",
      "sizeBytes",
    ]);
    expect(material).not.toHaveProperty("requestedCommand");
    expect(material).not.toHaveProperty("resolvedAt");
    expect(material).not.toHaveProperty("statHint");
  });

  it("EI6-3 diagnostic drift does not change the authoritative material", () => {
    writeExecutable("tool-a", "x");
    const id = captureFixture("tool-a");
    const drifted: LocalExecutorIdentity = {
      ...id,
      requestedCommand: "some/other/way/to/ask",
      resolvedAt: "2030-01-01T00:00:00.000Z",
      statHint: { dev: "1", ino: "2", mtimeMs: 3 },
    };
    expect(canonicalExecutorIdentityMaterial(drifted)).toEqual(canonicalExecutorIdentityMaterial(id));
    expect(verifyLocalExecutorIdentity(drifted).ok).toBe(true);
  });

  it("EI6-4 key order in the source object does not change serialization", () => {
    writeExecutable("tool-a", "x");
    const id = captureFixture("tool-a");
    const reordered = Object.fromEntries(
      Object.entries(id).sort(([a], [b]) => b.localeCompare(a))
    ) as unknown as LocalExecutorIdentity;
    expect(Object.keys(reordered)).not.toEqual(Object.keys(id));
    expect(serializeExecutorIdentity(reordered)).toBe(serializeExecutorIdentity(id));
  });

  it("EI6-5 a round-tripped descriptor still validates and verifies", () => {
    writeExecutable("tool-a", "x");
    const id = captureFixture("tool-a");
    const roundTripped = JSON.parse(serializeExecutorIdentity(id)) as Record<string, unknown>;
    const validation = validateExecutorIdentity(roundTripped);
    expect(validation.ok).toBe(true);
    expect(verifyLocalExecutorIdentity(roundTripped).ok).toBe(true);
  });
});

// ─── EI7: R4-LOCAL residual ──────────────────────────────────────────────────

describe("EI7 — R4-LOCAL residual boundary", () => {
  it("EI7-1 proves the inspected object's identity, and reports the time of that inspection", () => {
    writeExecutable("tool-a", "x");
    const id = captureFixture("tool-a");
    const result = verifyLocalExecutorIdentity(id);
    expect(result.ok).toBe(true);
    if (result.ok) {
      // The claim is about the object inspected AT verifiedAt, nothing later.
      expect(result.verifiedAt).toMatch(/^\d{4}-/);
      expect(result.resolvedPath).toBe(id.resolvedPath);
      expect(result.contentSha256).toBe(id.contentSha256);
    }
  });

  it("EI7-2 a replacement AFTER a successful verification is not detected by that verification", () => {
    writeExecutable("tool-a", "original");
    const id = captureFixture("tool-a");
    const before = verifyLocalExecutorIdentity(id);
    expect(before.ok).toBe(true);

    // R4-LOCAL, made explicit: the earlier PASS says nothing about the object
    // after it returned. Only a NEW verification observes the replacement, and
    // no verification can cover the interval up to the kernel's execve.
    writeExecutable("tool-a", "replaced");
    expect(verifyLocalExecutorIdentity(id).code).toBe("CONTENT_MISMATCH");
  });

  it("EI7-3 the module exposes no execute-by-verified-handle API — the residual is not hidden", async () => {
    const module = await import("./executor-identity.js");
    const exported = Object.keys(module);
    expect(exported).not.toContain("execVerified");
    expect(exported).not.toContain("spawnVerified");
    // Unchanged intent and unchanged breadth: "exec"/"spawn" anywhere in an
    // export name is still refused. The exclusion list gains exactly one more
    // domain word — "execution" alongside the existing "executor" — so that
    // `isForbiddenExecutionAuthorityEnvName` (C9), a predicate that executes
    // nothing, is not mistaken for an execute-by-verified-handle API.
    expect(exported.some(name => /spawn|exec(?!utor|ution)/i.test(name))).toBe(false);
  });
});
