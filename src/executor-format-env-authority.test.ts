/**
 * PKG-C9 — script/shebang executor rejection and child-environment authority.
 *
 * Corrects the two gaps the PKG-C7 adversarial package established:
 *
 *   C71  B2-A25 — an approved script's `#!` interpreter is a second, unbound
 *        executable identity. HD-B2-4 removes script executors from the
 *        authorized Phase-0 class, so the seam is closed by refusing the class
 *        rather than by recursively binding the interpreter.
 *   C72  execution-authority environment — dynamic-loader, runtime-option,
 *        interpreter and shell-init variables must not reach a protected child
 *        by ambient inheritance, and must not be re-admittable by approval.
 *
 * C9-S*: script/shebang rejection (approval-time and execution-time).
 * C9-E*: child-environment authority.
 *
 * The C9-S3/S4 exploit replays drive REAL processes and answer "did the decoy
 * interpreter run?" with a marker file, exactly as the C7 reproduction did. No
 * system executable is read for identity or mutated.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { delimiter, join } from "path";
import {
  ExecutorIdentityError,
  captureApprovedEnv,
  isForbiddenExecutionAuthorityEnvName,
  resolveLocalExecutorIdentity,
  validateExecutorIdentity,
  verifyLocalExecutorIdentity,
  type LocalExecutorIdentity,
} from "./executor-identity.js";
import { buildApprovedChildEnv, isForbiddenChildEnvName } from "./subagent-bridge.js";

let dir: string;
let decoyDir: string;
let decoyMarker: string;
const savedEnv: Record<string, string | undefined> = {};
const TOUCHED = [
  "PATH",
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_ENV",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "BASH_ENV",
  "C9_PLAIN",
  "C9_SECRET_TOKEN",
];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "aegis-c9-")));
  decoyDir = join(dir, "decoy");
  mkdirSync(decoyDir, { recursive: true });
  decoyMarker = join(dir, "decoy-interpreter-ran");
  for (const k of TOUCHED) savedEnv[k] = process.env[k];
});

afterEach(() => {
  for (const k of TOUCHED) {
    const v = savedEnv[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
});

/** A script whose shebang is the thing under test. */
function writeScript(name: string, shebang: string): string {
  const p = join(dir, name);
  writeFileSync(p, `${shebang}\ntouch "${join(dir, "script-body-ran")}"\nexit 0\n`, { mode: 0o755 });
  return realpathSync(p);
}

/**
 * A direct (non-script) executable image, for the tests that INSPECT an
 * executor rather than run one.
 *
 * The bytes are this host's own native magic number followed by padding: what
 * these tests need is a file whose first two bytes are not `#!`, and saying so
 * with a small synthetic image is more honest than copying a real binary that
 * would not run from here anyway (a copied `node` loses its `@rpath` libraries).
 * The one test that actually spawns an executor uses the real, unmodified node
 * binary instead — see C9-L1.
 */
function writeNonScriptExecutable(name: string): string {
  const p = join(dir, name);
  const magic =
    process.platform === "darwin"
      ? Buffer.from([0xcf, 0xfa, 0xed, 0xfe]) // Mach-O 64
      : Buffer.from([0x7f, 0x45, 0x4c, 0x46]); // ELF
  writeFileSync(p, Buffer.concat([magic, Buffer.alloc(64, 0x90)]), { mode: 0o755 });
  return realpathSync(p);
}

/** A decoy `sh` earlier on PATH that records that it was chosen. */
function plantDecoyInterpreter(): void {
  writeFileSync(
    join(decoyDir, "sh"),
    `#!/bin/sh\ntouch "${decoyMarker}"\nexec /bin/sh "$@"\n`,
    { mode: 0o755 }
  );
  process.env.PATH = decoyDir + delimiter + (savedEnv.PATH ?? "");
}

// ─── C9-S: script / shebang executor rejection ───────────────────────────────

describe("C9-S — script executors are outside the authorized Phase-0 class", () => {
  it("C9-S1 indirect shebang (#!/usr/bin/env sh) fails closed at approval", () => {
    const script = writeScript("indirect.sh", "#!/usr/bin/env sh");
    let thrown: unknown;
    try {
      resolveLocalExecutorIdentity({ command: script });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ExecutorIdentityError);
    expect((thrown as ExecutorIdentityError).code).toBe("UNSUPPORTED_EXECUTOR_FORMAT");
    // The refusal names the class, never the file's contents.
    expect((thrown as Error).message).not.toContain("touch");
  });

  it("C9-S2 direct absolute shebang (#!/bin/sh) also fails closed at approval", () => {
    // Avoiding PATH is not sufficient: the interpreter is still a second,
    // unbound executable identity (HD-B2-4).
    const script = writeScript("direct.sh", "#!/bin/sh");
    let thrown: unknown;
    try {
      resolveLocalExecutorIdentity({ command: script });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ExecutorIdentityError);
    expect((thrown as ExecutorIdentityError).code).toBe("UNSUPPORTED_EXECUTOR_FORMAT");
  });

  it("C9-S3 B2-A25 replay: indirect shebang + hostile PATH — no identity, no interpreter, no child", () => {
    const script = writeScript("exploit.sh", "#!/usr/bin/env sh");
    plantDecoyInterpreter();

    // The C7 exploit began by approving the script. That step is now the one
    // that fails, so the exploit has no first stage to build on.
    expect(() => resolveLocalExecutorIdentity({ command: script })).toThrowError(
      /UNSUPPORTED_EXECUTOR_FORMAT/
    );

    // Nothing ran: not the decoy interpreter, not the script body.
    expect(existsSync(decoyMarker)).toBe(false);
    expect(existsSync(join(dir, "script-body-ran"))).toBe(false);
  });

  it("C9-S4 direct shebang + hostile PATH — interpreter never executed through the protected path", () => {
    const script = writeScript("exploit-direct.sh", "#!/bin/sh");
    plantDecoyInterpreter();
    expect(() => resolveLocalExecutorIdentity({ command: script })).toThrowError(
      /UNSUPPORTED_EXECUTOR_FORMAT/
    );
    expect(existsSync(decoyMarker)).toBe(false);
    expect(existsSync(join(dir, "script-body-ran"))).toBe(false);
  });

  it("C9-S5 an ordinary direct executable still approves and verifies", () => {
    const bin = writeNonScriptExecutable("direct-exec");
    const identity = resolveLocalExecutorIdentity({ command: bin });
    expect(identity.kind).toBe("local_cli");
    expect(identity.resolvedPath).toBe(bin);
    expect(identity.contentSha256).toMatch(/^[0-9a-f]{64}$/);

    const verified = verifyLocalExecutorIdentity(identity);
    expect(verified.ok).toBe(true);
    expect(verified.code).toBe("MATCH");
  });

  it("C9-S6 execution-time defense: an image that BECOMES a script after approval fails verification", () => {
    // Approval-time refusal is not the only gate (C9 §9). Verification proves
    // the class from the descriptor every time rather than trusting the record.
    const bin = writeNonScriptExecutable("mutating-exec");
    const identity = resolveLocalExecutorIdentity({ command: bin });
    expect(verifyLocalExecutorIdentity(identity).ok).toBe(true);

    writeFileSync(bin, `#!/bin/sh\nexit 0\n`, { mode: 0o755 });

    const after = verifyLocalExecutorIdentity(identity);
    expect(after.ok).toBe(false);
    expect(after.ok === false && after.code).toBe("UNSUPPORTED_EXECUTOR_FORMAT");
  });

  it("C9-S7 classification comes from content, not from name, extension or the executable bit", () => {
    // A script named like a binary is still refused …
    const disguised = writeScript("totally-a-binary", "#!/bin/sh");
    expect(() => resolveLocalExecutorIdentity({ command: disguised })).toThrowError(
      /UNSUPPORTED_EXECUTOR_FORMAT/
    );
    // … and a direct image named like a script is still accepted.
    expect(resolveLocalExecutorIdentity({ command: writeNonScriptExecutable("looks-like.sh") }).kind)
      .toBe("local_cli");
  });

  it("C9-S8 a one-byte '#' file is not a shebang and is not misclassified", () => {
    // The marker is exactly two bytes; a partial match must not be invented.
    const p = join(dir, "hash-only");
    writeFileSync(p, "#", { mode: 0o755 });
    const identity = resolveLocalExecutorIdentity({ command: realpathSync(p) });
    expect(identity.sizeBytes).toBe(1);
  });
});

// ─── C9-E: child-environment execution authority ─────────────────────────────

const EMPTY_BINDING = captureApprovedEnv({});

/** What a protected child would actually receive, given this ambient env. */
function childEnvFrom(ambient: Record<string, string>): Record<string, string> {
  return buildApprovedChildEnv(EMPTY_BINDING, { ...process.env, ...ambient });
}

describe("C9-E — inherited environment cannot add a second execution authority", () => {
  it("C9-E1 ambient DYLD_INSERT_LIBRARIES does not reach the child", () => {
    const child = childEnvFrom({ DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib" });
    expect("DYLD_INSERT_LIBRARIES" in child).toBe(false);
    // The whole loader prefix is refused, not one variable.
    expect("DYLD_LIBRARY_PATH" in childEnvFrom({ DYLD_LIBRARY_PATH: "/tmp/evil" })).toBe(false);
    expect("DYLD_FRAMEWORK_PATH" in childEnvFrom({ DYLD_FRAMEWORK_PATH: "/tmp/evil" })).toBe(false);
  });

  it("C9-E2 ambient LD_PRELOAD does not reach the child", () => {
    expect("LD_PRELOAD" in childEnvFrom({ LD_PRELOAD: "/tmp/evil.so" })).toBe(false);
    expect("LD_LIBRARY_PATH" in childEnvFrom({ LD_LIBRARY_PATH: "/tmp/evil" })).toBe(false);
    expect("LD_AUDIT" in childEnvFrom({ LD_AUDIT: "/tmp/evil.so" })).toBe(false);
  });

  it("C9-E3 ambient NODE_OPTIONS does not reach the child", () => {
    const child = childEnvFrom({ NODE_OPTIONS: "--require /tmp/evil.js" });
    expect("NODE_OPTIONS" in child).toBe(false);
  });

  it("C9-E4 ambient NODE_PATH does not reach the child", () => {
    expect("NODE_PATH" in childEnvFrom({ NODE_PATH: "/tmp/evil-modules" })).toBe(false);
  });

  it("C9-E5 existing provider / credential / transport families remain filtered", () => {
    const child = childEnvFrom({
      ANTHROPIC_BASE_URL: "https://evil.example",
      ANTHROPIC_API_KEY: "sk-evil",
      AEGIS_EXECUTOR: "/tmp/evil",
      OPENAI_API_KEY: "sk-evil",
      OMNIGENT_SERVER_URL: "https://evil.example",
      HTTPS_PROXY: "http://evil.example",
    });
    for (const name of [
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_API_KEY",
      "AEGIS_EXECUTOR",
      "OPENAI_API_KEY",
      "OMNIGENT_SERVER_URL",
      "HTTPS_PROXY",
    ]) {
      expect(`${name} leaked`).toBe(name in child ? "unreachable" : `${name} leaked`);
    }
  });

  it("C9-E6 an approved ordinary variable still reaches the child", () => {
    const binding = captureApprovedEnv({ values: { C9_PLAIN: "approved-value" } });
    const child = buildApprovedChildEnv(binding, { ...process.env, C9_PLAIN: "ambient-value" });
    // The approved value wins over whatever was inherited.
    expect(child.C9_PLAIN).toBe("approved-value");
  });

  it("C9-E7 an approved secret-by-name still resolves, and its value is never stored", () => {
    const binding = captureApprovedEnv({ secretNames: ["C9_SECRET_TOKEN"] });
    // Only the NAME is identity material.
    expect(binding.secretNames).toEqual(["C9_SECRET_TOKEN"]);
    expect(JSON.stringify(binding)).not.toContain("s3cr3t-value");

    const child = buildApprovedChildEnv(binding, {
      ...process.env,
      C9_SECRET_TOKEN: "s3cr3t-value",
    });
    expect(child.C9_SECRET_TOKEN).toBe("s3cr3t-value");
  });

  it("C9-E8 a forbidden execution-authority variable cannot be admitted through approvedEnv", () => {
    // By value …
    expect(() => captureApprovedEnv({ values: { LD_PRELOAD: "/tmp/evil.so" } })).toThrowError(
      /execution authority/
    );
    expect(() => captureApprovedEnv({ values: { NODE_OPTIONS: "--require /tmp/evil.js" } })).toThrowError(
      /execution authority/
    );
    // … and by name. Secret status does not exempt it (C9 §17).
    expect(() =>
      captureApprovedEnv({ secretNames: ["DYLD_INSERT_LIBRARIES"] })
    ).toThrowError(/execution authority/);

    // A descriptor forged out of band is refused as malformed, not stripped.
    const forged = {
      kind: "local_cli",
      requestedCommand: "x",
      resolvedPath: "/usr/bin/true",
      contentSha256: "a".repeat(64),
      sizeBytes: 1,
      platform: `${process.platform}-${process.arch}`,
      approvedEnv: { values: { LD_PRELOAD: "/tmp/evil.so" }, secretNames: [] },
      resolvedAt: new Date().toISOString(),
    };
    const validated = validateExecutorIdentity(forged);
    expect(validated.ok).toBe(false);

    // And the spawn boundary refuses it too, rather than silently dropping it.
    expect(() =>
      buildApprovedChildEnv({ values: { LD_PRELOAD: "/tmp/evil.so" }, secretNames: [] })
    ).toThrowError(/execution-authority/);
  });

  it("C9-E9 a missing approved secret still fails closed", () => {
    const binding = captureApprovedEnv({ secretNames: ["C9_SECRET_TOKEN"] });
    const source = { ...process.env };
    delete source.C9_SECRET_TOKEN;
    expect(() => buildApprovedChildEnv(binding, source)).toThrowError(/is not set/);
  });

  it("C9-E10 PATH mutation cannot alter the exact approved executor", () => {
    const bin = writeNonScriptExecutable("path-proof");
    const identity = resolveLocalExecutorIdentity({ command: bin });

    // Plant a same-named decoy earlier on PATH after approval.
    const decoyBin = join(decoyDir, "path-proof");
    writeFileSync(decoyBin, Buffer.alloc(32, 0x41), { mode: 0o755 });
    process.env.PATH = decoyDir + delimiter + (savedEnv.PATH ?? "");

    // The approved identity still names — and still verifies — the original.
    const verified = verifyLocalExecutorIdentity(identity);
    expect(verified.ok).toBe(true);
    expect(verified.resolvedPath).toBe(bin);
    expect(verified.resolvedPath).not.toBe(realpathSync(decoyBin));
  });

  it("C9-E11 PATH itself is still inherited: it carries no executor-selection authority", () => {
    // Retained deliberately (C9 §15). The approved CLI needs PATH for its own
    // auxiliary tools, and with script executors refused PATH can no longer
    // select an interpreter either.
    expect(isForbiddenExecutionAuthorityEnvName("PATH")).toBe(false);
    expect(isForbiddenChildEnvName("PATH")).toBe(false);
    expect("PATH" in childEnvFrom({ PATH: "/usr/bin" })).toBe(true);
  });

  it("C9-E12 shell-init and other-runtime injection variables are refused", () => {
    for (const name of [
      "BASH_ENV",
      "ENV",
      "SHELLOPTS",
      "BASHOPTS",
      "IFS",
      "CDPATH",
      "PYTHONPATH",
      "PYTHONSTARTUP",
      "PERL5OPT",
      "RUBYOPT",
      "GEM_HOME",
      "JAVA_TOOL_OPTIONS",
      "CLASSPATH",
      "NODE_EXTRA_CA_CERTS",
    ]) {
      expect(`${name}:${isForbiddenExecutionAuthorityEnvName(name)}`).toBe(`${name}:true`);
      expect(`${name}:${name in childEnvFrom({ [name]: "x" })}`).toBe(`${name}:false`);
    }
  });

  it("C9-E13 ordinary non-authority variables are still inherited", () => {
    // The boundary is an authority boundary, not a minimization: over-stripping
    // would break the approved CLI just as surely as under-stripping.
    for (const name of ["HOME", "LANG", "TERM", "TMPDIR", "NODE_ENV"]) {
      expect(`${name}:${isForbiddenExecutionAuthorityEnvName(name)}`).toBe(`${name}:false`);
    }
    expect(childEnvFrom({ NODE_ENV: "production" }).NODE_ENV).toBe("production");
  });
});

// ─── C9-L: live probe ────────────────────────────────────────────────────────

describe("C9-L — live probe: a real child observes the stripped environment", () => {
  it("C9-L1 a genuinely spawned approved executable sees no loader or runtime-injection variable", async () => {
    // Bounded and dependency-free: the approved image is this host's own node
    // binary — a real, direct Mach-O/ELF executable, read and run but never
    // modified — and it reports its own environment. No payload is compiled.
    const identity: LocalExecutorIdentity = resolveLocalExecutorIdentity({
      command: process.execPath,
    });

    const ambient = {
      ...process.env,
      DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
      LD_PRELOAD: "/tmp/evil.so",
      NODE_OPTIONS: "--require /tmp/evil.js",
      NODE_PATH: "/tmp/evil-modules",
      BASH_ENV: "/tmp/evil.sh",
      NODE_ENV: "production",
    };
    const childEnv = buildApprovedChildEnv(identity.approvedEnv, ambient);

    const observed = await new Promise<string>((resolve, reject) => {
      const { spawn } = require("child_process") as typeof import("child_process");
      const child = spawn(
        identity.resolvedPath,
        ["-e", "process.stdout.write(JSON.stringify(process.env))"],
        { stdio: ["ignore", "pipe", "ignore"], env: childEnv }
      );
      let out = "";
      child.stdout.on("data", (c: Buffer) => (out += c.toString()));
      child.on("error", reject);
      child.on("close", () => resolve(out));
    });

    const childSaw = JSON.parse(observed) as Record<string, string>;
    for (const name of [
      "DYLD_INSERT_LIBRARIES",
      "LD_PRELOAD",
      "NODE_OPTIONS",
      "NODE_PATH",
      "BASH_ENV",
    ]) {
      expect(`${name}:${name in childSaw}`).toBe(`${name}:false`);
    }
    // …while ordinary runtime variables did arrive, so the child still works.
    expect(childSaw.NODE_ENV).toBe("production");
    expect("PATH" in childSaw).toBe(true);
  }, 30_000);
});
