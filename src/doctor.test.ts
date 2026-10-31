import { describe, expect, it, beforeAll, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  appendFileSync,
  copyFileSync,
  chmodSync,
  readdirSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contextForProject } from "./project-context.js";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";
import { formatDoctorReport, runDoctor, type DoctorReport } from "./doctor.js";

const ROOT = process.cwd();
const BIN = join(ROOT, "bin", "aegis.js");

function projectRoot(prefix = "aegis-doctor-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function context(root: string) {
  return contextForProject("doctor-test", root);
}

function localRuntime() {
  return resolveLocalExecutorIdentity({ command: process.execPath });
}

function baseReport(overrides: Parameters<typeof runDoctor>[1] = {}): DoctorReport {
  const root = projectRoot();
  try {
    return runDoctor(context(root), {
      resolveRuntimeIdentity: localRuntime,
      credentialProbe: () => ({
        status: "NOT_PROVABLE",
        detail: "test seam: local CLI auth is not proven",
      }),
      policyConfig: {},
      ...overrides,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function check(report: DoctorReport, id: string) {
  return report.checks.find((candidate) => candidate.id === id);
}

function cliResult(env: NodeJS.ProcessEnv): { code: number; stdout: string; stderr: string } {
  try {
    return {
      code: 0,
      stdout: execFileSync(process.execPath, [BIN, "doctor"], { cwd: ROOT, env, encoding: "utf8" }),
      stderr: "",
    };
  } catch (error) {
    const result = error as { status?: number; stdout?: Buffer | string; stderr?: Buffer | string };
    return {
      code: result.status ?? 1,
      stdout: result.stdout?.toString() ?? "",
      stderr: result.stderr?.toString() ?? "",
    };
  }
}

function cleanCliEnv(root: string, path: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, AEGIS_ROOT: root, PATH: path };
  delete env["ANTHROPIC_API_KEY"];
  delete env["ANTHROPIC_AUTH_TOKEN"];
  delete env["OMNIGENT_SERVER_URL"];
  return env;
}

function executableFixtures(prefix: string): { root: string; selected: string; decoyDir: string; decoy: string } {
  const root = projectRoot(prefix);
  const selected = join(root, "selected-executor");
  const decoyDir = join(root, "decoy-bin");
  const decoy = join(decoyDir, "claude");
  mkdirSync(decoyDir);
  copyFileSync(process.execPath, selected);
  copyFileSync(process.execPath, decoy);
  chmodSync(decoy, 0o644);
  appendFileSync(decoy, Buffer.from([0]));
  chmodSync(selected, 0o755);
  chmodSync(decoy, 0o755);
  return { root, selected, decoyDir, decoy };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

/** These tests run `npm run build` first; a cold tsc build takes longer than vitest's 5 s default. */
const BUILD_TIMEOUT_MS = 180_000;

describe("Public Alpha readiness doctor", () => {
  it("reports the exact enabled adapter and active Alpha role readiness", () => {
    const report = baseReport();
    const output = formatDoctorReport(report);

    expect(check(report, "alpha-adapters")).toMatchObject({ status: "PASS" });
    expect(check(report, "unsupported-adapters")).toMatchObject({ status: "PASS" });
    expect(check(report, "spec-assignment")).toMatchObject({ status: "PASS" });
    expect(check(report, "plan-assignment")).toMatchObject({ status: "PASS" });
    expect(check(report, "worker-assignment")).toMatchObject({ status: "PASS" });
    expect(check(report, "audit-assignment")).toMatchObject({ status: "PASS" });
    expect(output).toContain("Enabled Alpha adapters: claude / ClaudeCodeAdapter (all roles); codex / CodexCliAdapter (worker only, text-only); deepseek-acp / DeepseekAcpAdapter (worker only, text-only).");
    expect(output).toContain("Spec Agent assignment ready");
    expect(output).toContain("Plan Agent assignment ready");
    expect(output).toContain("Worker assignment ready");
    expect(output).toContain("Audit Judge assignment ready");
  });

  it("A2-02 blocks when the supported runtime is missing", () => {
    const report = baseReport({
      resolveRuntimeIdentity: () => {
        const error = new Error("not found") as Error & { code: string };
        error.code = "COMMAND_UNRESOLVABLE";
        throw error;
      },
    });

    expect(report.status).toBe("BLOCKED");
    expect(check(report, "runtime-executable")).toMatchObject({ status: "BLOCKED" });
    expect(formatDoctorReport(report)).toContain("Install the supported Claude Code CLI");
  });

  it("A2-03 reports authoritative executable identity without secrets", () => {
    const report = baseReport();
    const output = formatDoctorReport(report);

    expect(check(report, "runtime-identity")).toMatchObject({ status: "PASS" });
    expect(output).toContain(localRuntime().contentSha256);
    expect(output).toContain(localRuntime().resolvedPath);
    expect(output).not.toContain("ANTHROPIC_API_KEY=");
  });

  it("R1/R4 uses a valid executor override and fails closed for an invalid one", () => {
    const fixture = executableFixtures("aegis-doctor-override-");
    const emptyPath = join(fixture.root, "empty-path");
    mkdirSync(emptyPath);
    try {
      vi.stubEnv("AEGIS_EXECUTOR", fixture.selected);
      vi.stubEnv("PATH", emptyPath);
      const valid = runDoctor(context(fixture.root), {
        policyConfig: {},
        credentialProbe: () => ({ status: "NOT_PROVABLE", detail: "test" }),
      });
      const validOutput = formatDoctorReport(valid);
      expect(check(valid, "runtime-executable")).toMatchObject({ status: "PASS" });
      expect(validOutput).toContain(fixture.selected);
      expect(validOutput).not.toContain("Claude Code CLI is not discoverable");
      expect(validOutput).not.toContain("Install the supported Claude Code CLI");

      vi.stubEnv("AEGIS_EXECUTOR", join(fixture.root, "missing-executor"));
      const invalid = runDoctor(context(fixture.root), {
        policyConfig: {},
        credentialProbe: () => ({ status: "NOT_PROVABLE", detail: "test" }),
      });
      const invalidOutput = formatDoctorReport(invalid);
      expect(check(invalid, "runtime-executable")).toMatchObject({ status: "BLOCKED" });
      expect(invalidOutput).toContain("Verify the configured local executor is installed and inspectable");
      expect(invalidOutput).not.toContain("Install the supported Claude Code CLI");
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("R2 reports the configured executor identity instead of a PATH claude decoy", () => {
    const fixture = executableFixtures("aegis-doctor-decoy-");
    try {
      vi.stubEnv("AEGIS_EXECUTOR", fixture.selected);
      vi.stubEnv("PATH", fixture.decoyDir);
      const report = runDoctor(context(fixture.root), {
        policyConfig: {},
        credentialProbe: () => ({ status: "NOT_PROVABLE", detail: "test" }),
      });
      const selectedIdentity = resolveLocalExecutorIdentity({ command: fixture.selected });
      const decoyIdentity = resolveLocalExecutorIdentity({ command: fixture.decoy });
      const output = formatDoctorReport(report);

      expect(check(report, "runtime-executable")).toMatchObject({ status: "PASS" });
      expect(output).toContain(selectedIdentity.contentSha256);
      expect(output).toContain(selectedIdentity.resolvedPath);
      expect(output).not.toContain(decoyIdentity.contentSha256);
      expect(output).not.toContain(decoyIdentity.resolvedPath);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("A2-04 blocks a credential probe that can definitely establish absence", () => {
    const report = baseReport({
      credentialProbe: () => ({ status: "ABSENT", detail: "test seam: credential absent" }),
    });

    expect(report.status).toBe("BLOCKED");
    expect(check(report, "credential-auth")).toMatchObject({ status: "BLOCKED" });
  });

  it("A2-05 never turns unprovable CLI authentication into a false PASS", () => {
    const report = baseReport();

    expect(check(report, "credential-auth")).toMatchObject({ status: "WARN" });
    expect(report.status).toBe("WARN");
    expect(formatDoctorReport(report)).toContain("NOT_PROVABLE");
  });

  it("A2-06 reports an independent governed reviewer when L2 is owed", () => {
    const report = baseReport({ l2Required: true });

    expect(check(report, "writer-assignment")).toMatchObject({ status: "PASS" });
    expect(check(report, "reviewer-assignment")).toMatchObject({ status: "PASS" });
    expect(formatDoctorReport(report)).toContain("Configured reviewer (configured preview, not a run record)"); // F5 A0 C-DR-604 (externally accepted copy)
  });

  it("A2-07 blocks L2 when policy constraints leave no independent reviewer", () => {
    const report = baseReport({
      policyConfig: { allowedModels: ["sonnet"] },
      l2Required: true,
    });

    expect(report.status).toBe("BLOCKED");
    expect(check(report, "writer-assignment")).toMatchObject({ status: "PASS" });
    expect(check(report, "reviewer-assignment")).toMatchObject({ status: "BLOCKED" });
    expect(formatDoctorReport(report)).toContain("do not enable self-review");
  });

  it("A2-08 does not block when the existing verifier policy says L2 is not owed", () => {
    const report = baseReport({
      policyConfig: { allowedModels: ["sonnet"] },
      l2Required: false,
    });

    expect(report.status).toBe("WARN");
    expect(check(report, "reviewer-assignment")).toMatchObject({ status: "PASS" });
    expect(formatDoctorReport(report)).toContain("reviewer absence is non-blocking");
  });

  it("A2-09 blocks unsupported provider routes without presenting them as Alpha runtime support", () => {
    const report = baseReport({ policyConfig: { harness: "openai" } });
    const output = formatDoctorReport(report);

    expect(report.status).toBe("BLOCKED");
    expect(check(report, "assignment-policy")).toMatchObject({ status: "BLOCKED" });
    expect(output).not.toMatch(/gpt-|OpenAI|DeepSeek|Ollama/);
    expect(output).toContain("no executable authority was inferred");
  });

  it("A2-10 reports the local-only boundary as PASS", () => {
    const report = baseReport();

    expect(check(report, "execution-mode")).toMatchObject({
      status: "PASS",
      summary: expect.stringContaining("LOCAL_ONLY"),
    });
  });

  it("A2-11 never prints a credential value", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "doctor-secret-must-not-appear");
    const root = projectRoot("aegis-doctor-secret-");
    try {
      const report = runDoctor(context(root), {
        resolveRuntimeIdentity: localRuntime,
        policyConfig: {},
      });
      expect(formatDoctorReport(report)).not.toContain("doctor-secret-must-not-appear");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("A2-12 keeps the doctor read-only", () => {
    const root = projectRoot("aegis-doctor-read-only-");
    try {
      const before = readdirSync(root);
      runDoctor(context(root), {
        resolveRuntimeIdentity: localRuntime,
        credentialProbe: () => ({ status: "NOT_PROVABLE", detail: "test" }),
        policyConfig: {},
      });
      expect(readdirSync(root)).toEqual(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("A2-01/A2-03/A2-05/A2-10 exercise the real CLI entrypoint read-only", () => {
    execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "ignore" });
    const root = projectRoot("aegis-doctor-cli-");
    const binDir = join(root, "bin");
    mkdirSync(binDir);
    symlinkSync(process.execPath, join(binDir, "claude"));
    try {
      const before = readdirSync(root).sort();
      const result = cliResult(cleanCliEnv(root, binDir));
      const after = readdirSync(root).sort();

      expect(result.code).toBe(0);
      expect(result.stdout).toContain("Aegis Doctor");
      expect(result.stdout).toContain("LOCAL_ONLY");
      expect(result.stdout).toContain("NOT_PROVABLE");
      expect(after).toEqual(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, BUILD_TIMEOUT_MS);

  it("A2-02 exercises the real CLI blocked exit", () => {
    execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "ignore" });
    const root = projectRoot("aegis-doctor-cli-missing-");
    const emptyPath = join(root, "empty");
    mkdirSync(emptyPath);
    try {
      const result = cliResult(cleanCliEnv(root, emptyPath));
      expect(result.code).not.toBe(0);
      expect(result.stdout).toContain("[BLOCKED] runtime-executable");
      expect(result.stdout).toContain("Install the supported Claude Code CLI");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, BUILD_TIMEOUT_MS);
});
