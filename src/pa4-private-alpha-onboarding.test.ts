/**
 * PA-4 — Private Alpha onboarding, environment truth, and verification-subject
 * labeling.
 *
 * Product behavior covered here:
 *   - `project init --working-dir` accepts only an existing directory, stores
 *     its canonical absolute path, and fails closed (nothing written) otherwise;
 *   - `project current` / `project list` expose the target working directory
 *     separately from Aegis storage;
 *   - the governance projection carries a server-resolved `targetDirectory`;
 *   - `doctor` reports target/environment structure read-only, with no names
 *     or values of environment variables;
 *   - onboarding docs and Dashboard copy state the in-place target model and
 *     response-only verification truthfully.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { request } from "node:http";
import {
  __resetAegisRootForTests,
  canonicalTargetWorkingDirectory,
  contextForProject,
  describeTargetDirectory,
  loadGlobalConfig,
  TargetDirectoryError,
} from "./project-context.js";
import { cmdProjectInit, summarizeProject } from "./project-commands.js";
import { createRun, defaultRunConfig, patchRun } from "./run-store.js";
import { projectGovernanceView } from "./governance-view.js";
import { formatDoctorReport, runDoctor } from "./doctor.js";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";

const REPO = process.cwd();
const BIN = join(REPO, "bin", "aegis.js");
const DASHBOARD_BIN = join(REPO, "bin", "aegis-dashboard.js");
const read = (rel: string): string => readFileSync(join(REPO, rel), "utf8");

let scratch: string;
let stateRoot: string;
let target: string;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "aegis-pa4-")));
  stateRoot = join(scratch, "state");
  target = join(scratch, "repo");
  mkdirSync(stateRoot);
  mkdirSync(target);
  process.env.AEGIS_ROOT = stateRoot;
  delete process.env.AEGIS_PROJECT;
  __resetAegisRootForTests();
});

afterEach(() => {
  delete process.env.AEGIS_ROOT;
  __resetAegisRootForTests();
  rmSync(scratch, { recursive: true, force: true });
});

// ─── Phase 2: project init --working-dir ─────────────────────────────────────

describe("PA-4 project init target working directory", () => {
  it("accepts an existing directory and stores it canonically and absolutely", () => {
    const link = join(scratch, "repo-link");
    symlinkSync(target, link);
    const viaRelativeSymlink = relative(process.cwd(), link);

    const config = cmdProjectInit("app", { workingDir: viaRelativeSymlink });

    expect(config.workingDirectory).toBe(realpathSync(target));
    const stored = JSON.parse(readFileSync(join(contextForProject("app", stateRoot).root, "project.json"), "utf8"));
    expect(stored.workingDirectory).toBe(realpathSync(target));
    expect(loadGlobalConfig(stateRoot).projects?.app?.workingDirectory).toBe(realpathSync(target));
  });

  it("does not create, copy, or modify anything in the target directory", () => {
    writeFileSync(join(target, "README.md"), "untouched\n");
    cmdProjectInit("app", { workingDir: target });
    expect(readdirSync(target)).toEqual(["README.md"]);
    expect(readFileSync(join(target, "README.md"), "utf8")).toBe("untouched\n");
  });

  it.each([
    ["a nonexistent path", () => join(scratch, "missing"), "not_found"],
    ["a file where a directory is expected", () => {
      const file = join(scratch, "file.txt");
      writeFileSync(file, "x");
      return file;
    }, "not_a_directory"],
    ["an empty value", () => "", "missing_value"],
    ["a path inside the Aegis state directory", () => {
      mkdirSync(join(stateRoot, "projects"), { recursive: true });
      return join(stateRoot, "projects");
    }, "inside_aegis_state"],
  ])("refuses %s and writes nothing", (_label, pathOf, code) => {
    const value = pathOf();
    let error: unknown;
    try {
      cmdProjectInit("app", { workingDir: value });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(TargetDirectoryError);
    expect((error as TargetDirectoryError).code).toBe(code);
    expect(existsSync(contextForProject("app", stateRoot).root)).toBe(false);
    expect(existsSync(join(stateRoot, "aegis.json"))).toBe(false);
  });

  it("never substitutes the current directory for an invalid explicit value", () => {
    expect(() => canonicalTargetWorkingDirectory(join(scratch, "missing"), stateRoot)).toThrow(TargetDirectoryError);
    expect(() => canonicalTargetWorkingDirectory(undefined, stateRoot)).toThrow(TargetDirectoryError);
  });

  it("keeps the existing no-working-dir init and project identity rules", () => {
    const config = cmdProjectInit("plain");
    expect(config.workingDirectory).toBeUndefined();
    expect(() => cmdProjectInit("has space", { workingDir: target })).toThrow(/invalid project name/);
    expect(() => cmdProjectInit("plain", { workingDir: target })).toThrow(/already exists/);
  });
});

// ─── Phase 3: current / list summary ─────────────────────────────────────────

describe("PA-4 project summary separates Aegis storage from the target", () => {
  it("reports the configured target, its status, and in-place editing", () => {
    cmdProjectInit("app", { workingDir: target });
    const ctx = contextForProject("app", stateRoot);
    const summary = summarizeProject(ctx, stateRoot);
    expect(summary).toMatchObject({
      name: "app",
      root: ctx.root,
      storage: "project",
      workingDirectory: realpathSync(target),
      workingDirectoryStatus: "ok",
      editsInPlace: true,
    });
    expect(summary.root).not.toBe(summary.workingDirectory);
  });

  it("describes unconfigured, legacy-relative, and vanished targets without throwing", () => {
    expect(describeTargetDirectory(undefined)).toEqual({ path: null, status: "not_configured" });
    expect(describeTargetDirectory("relative/repo")).toEqual({ path: "relative/repo", status: "not_absolute" });
    const gone = join(scratch, "gone");
    expect(describeTargetDirectory(gone)).toEqual({ path: gone, status: "missing" });
    const file = join(scratch, "f");
    writeFileSync(file, "");
    expect(describeTargetDirectory(file)).toEqual({ path: file, status: "not_a_directory" });
  });
});

// ─── Phase 4: governance projection ──────────────────────────────────────────

describe("PA-4 governance projection resolves the target directory server-side", () => {
  const EXEC = "exec_pa4_target_0001";

  it("uses the run's own binding when it exists", () => {
    cmdProjectInit("app", { workingDir: target });
    const ctx = contextForProject("app", stateRoot);
    const other = join(scratch, "other");
    mkdirSync(other);
    const run = createRun(ctx, null, defaultRunConfig(), "goal", { executionId: EXEC });
    patchRun(ctx, run.id, { boundWorkspace: realpathSync(other) });

    const view = projectGovernanceView(ctx, EXEC);
    expect(view.targetDirectory).toEqual({
      source: "run_binding",
      path: realpathSync(other),
      status: "ok",
      editsInPlace: true,
    });
  });

  it("reports the project configuration for a not-yet-bound, unfinished run", () => {
    cmdProjectInit("app", { workingDir: target });
    const ctx = contextForProject("app", stateRoot);
    createRun(ctx, null, defaultRunConfig(), "goal", { executionId: EXEC });

    const view = projectGovernanceView(ctx, EXEC);
    expect(view.targetDirectory).toMatchObject({ source: "project_config", path: realpathSync(target), status: "ok" });
  });

  it("reports unbound when neither a binding nor a configured target applies", () => {
    cmdProjectInit("app");
    const ctx = contextForProject("app", stateRoot);
    createRun(ctx, null, defaultRunConfig(), "goal", { executionId: EXEC });
    expect(projectGovernanceView(ctx, EXEC).targetDirectory).toMatchObject({ source: "unbound", path: null });

    const finished = contextForProject("done", stateRoot);
    cmdProjectInit("done", { workingDir: target });
    const run = createRun(finished, null, defaultRunConfig(), "goal", { executionId: "exec_pa4_target_0002" });
    patchRun(finished, run.id, { status: "completed" });
    expect(projectGovernanceView(finished, "exec_pa4_target_0002").targetDirectory.source).toBe("unbound");
  });

  it("marks an unprojectable execution as unavailable", () => {
    cmdProjectInit("app", { workingDir: target });
    const view = projectGovernanceView(contextForProject("app", stateRoot), "not a valid id");
    expect(view.targetDirectory).toMatchObject({ source: "unavailable", path: null });
  });

  it("does not change approval admissibility or plan binding fields", () => {
    cmdProjectInit("app", { workingDir: target });
    const ctx = contextForProject("app", stateRoot);
    createRun(ctx, null, defaultRunConfig(), "goal", { executionId: EXEC });
    const view = projectGovernanceView(ctx, EXEC);
    expect(view.approvalAdmissibility.ok).toBe(false);
    expect(view.plan.planHash).toBeNull();
    expect(view.plan.decisionId).toBeNull();
    expect(view.controls.approve.enabled).toBe(false);
  });
});

// ─── Phase 5/6: doctor ───────────────────────────────────────────────────────

describe("PA-4 doctor target and environment rows", () => {
  const localRuntime = () => resolveLocalExecutorIdentity({ command: process.execPath });
  const base = { resolveRuntimeIdentity: localRuntime, policyConfig: {}, credentialProbe: () => ({ status: "NOT_PROVABLE" as const, detail: "test" }) };
  const row = (report: ReturnType<typeof runDoctor>, id: string) => report.checks.find(c => c.id === id);

  it("reports a configured, existing git target as PASS and never writes to it", () => {
    mkdirSync(join(target, ".git"));
    cmdProjectInit("app", { workingDir: target });
    const before = readdirSync(target).sort();
    const report = runDoctor(contextForProject("app", stateRoot), { ...base, env: {} });
    expect(row(report, "target-directory")).toMatchObject({ status: "PASS" });
    expect(row(report, "target-directory")?.summary).toContain(realpathSync(target));
    expect(row(report, "target-directory")?.summary).toMatch(/in place/);
    expect(readdirSync(target).sort()).toEqual(before);
  });

  it("warns when no target is configured and blocks when the target vanished", () => {
    cmdProjectInit("plain");
    expect(row(runDoctor(contextForProject("plain", stateRoot), { ...base, env: {} }), "target-directory"))
      .toMatchObject({ status: "WARN" });

    const vanishing = join(scratch, "vanishing");
    mkdirSync(vanishing);
    cmdProjectInit("gone", { workingDir: vanishing });
    rmSync(vanishing, { recursive: true });
    const report = runDoctor(contextForProject("gone", stateRoot), { ...base, env: {} });
    expect(row(report, "target-directory")).toMatchObject({ status: "BLOCKED" });
    expect(row(report, "target-directory")?.summary).toContain("workspace_missing");
  });

  it("AEG-012: a project with no target is told that a run is refused, not that workers use the current directory", () => {
    cmdProjectInit("plain");
    const summary = row(runDoctor(contextForProject("plain", stateRoot), { ...base, env: {} }), "target-directory")?.summary ?? "";
    expect(summary).toMatch(/A run is refused before any worker starts/);
    expect(summary).not.toMatch(/current directory/);
  });

  it("warns when the target is not a git repository or holds Aegis state", () => {
    cmdProjectInit("app", { workingDir: target });
    expect(row(runDoctor(contextForProject("app", stateRoot), { ...base, env: {} }), "target-directory")?.summary)
      .toMatch(/not inside a git repository/);

    const innerState = join(target, ".aegis");
    process.env.AEGIS_ROOT = innerState;
    __resetAegisRootForTests();
    mkdirSync(join(target, ".git"));
    cmdProjectInit("inner", { workingDir: target });
    const report = runDoctor(contextForProject("inner", innerState), { ...base, env: {} });
    expect(row(report, "target-directory")).toMatchObject({ status: "WARN" });
    expect(row(report, "target-directory")?.summary).toMatch(/Aegis state for this project is stored inside it/);
  });

  it("reports child-environment structure as counts only, never names or values", () => {
    cmdProjectInit("app", { workingDir: target });
    const env = {
      PATH: "/usr/bin",
      HOME: "/home/x",
      ANTHROPIC_API_KEY: "sk-pa4-secret-value",
      HTTPS_PROXY: "http://user:pa4-proxy-pass@proxy:8080",
      GITHUB_TOKEN: "ghp_pa4tokenvalue",
      NODE_EXTRA_CA_CERTS: "/etc/pa4-ca.pem",
      AEGIS_ROOT: stateRoot,
    };
    const report = runDoctor(contextForProject("app", stateRoot), { ...base, env });
    const output = formatDoctorReport(report);
    const envRow = row(report, "child-environment");

    expect(envRow).toMatchObject({ status: "WARN" });
    expect(envRow?.summary).toContain("1 ANTHROPIC_*");
    expect(envRow?.summary).toContain("1 proxy");
    expect(envRow?.summary).toContain("1 other credential-like");
    expect(envRow?.summary).toContain("1 loader/runtime-injection");
    for (const secret of ["sk-pa4-secret-value", "pa4-proxy-pass", "ghp_pa4tokenvalue", "/etc/pa4-ca.pem"]) {
      expect(output).not.toContain(secret);
    }
    for (const name of ["ANTHROPIC_API_KEY", "GITHUB_TOKEN", "HTTPS_PROXY="]) {
      expect(envRow?.summary).not.toContain(name);
    }
  });

  it("is PASS for an environment with nothing removed", () => {
    cmdProjectInit("app", { workingDir: target });
    const report = runDoctor(contextForProject("app", stateRoot), { ...base, env: { PATH: "/usr/bin", HOME: "/h" } });
    expect(row(report, "child-environment")).toMatchObject({ status: "PASS" });
  });
});

// ─── CLI surfaces (compiled) ─────────────────────────────────────────────────

describe("PA-4 CLI project surfaces", () => {
  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: REPO, stdio: "ignore" });
  }, 120_000);

  function cli(args: string[]): { code: number; stdout: string; stderr: string } {
    try {
      const stdout = execFileSync(process.execPath, [BIN, ...args], {
        cwd: scratch,
        env: { ...process.env, AEGIS_ROOT: stateRoot, AEGIS_HMAC_SECRET: "pa4-test-secret" },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { code: 0, stdout, stderr: "" };
    } catch (error) {
      const e = error as { status?: number; stdout?: string; stderr?: string };
      return { code: e.status ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
    }
  }

  it("init, current, and list expose the canonical target working directory", () => {
    const init = cli(["project", "init", "app", "--working-dir", target]);
    expect(init.code).toBe(0);
    expect(JSON.parse(init.stdout)).toMatchObject({ created: true, workingDirectory: realpathSync(target), editsInPlace: true });

    const current = JSON.parse(cli(["project", "current"]).stdout);
    expect(current).toMatchObject({
      name: "app",
      storage: "project",
      workingDirectory: realpathSync(target),
      workingDirectoryStatus: "ok",
      editsInPlace: true,
    });
    expect(current.root).toBe(contextForProject("app", stateRoot).root);
    expect(current.note).toMatch(/git diff/);

    const list = JSON.parse(cli(["project", "list"]).stdout);
    expect(list.projects).toEqual([
      expect.objectContaining({ name: "app", workingDirectory: realpathSync(target), workingDirectoryStatus: "ok" }),
    ]);
  });

  it("fails closed on a missing --working-dir value or an invalid path", () => {
    const missingValue = cli(["project", "init", "app", "--working-dir"]);
    expect(missingValue.code).not.toBe(0);
    expect(missingValue.stderr).toMatch(/--working-dir requires/);

    const missingPath = cli(["project", "init", "app", "--working-dir", join(scratch, "nope")]);
    expect(missingPath.code).not.toBe(0);
    expect(missingPath.stderr).toMatch(/does not exist/);
    expect(missingPath.stderr).not.toMatch(/\n\s+at /); // a message, not a stack trace

    expect(existsSync(contextForProject("app", stateRoot).root)).toBe(false);
  });

  it("help text states in-place editing and that `aegis run` does not use workspaces", () => {
    const help = execFileSync(process.execPath, [BIN, "--help"], { encoding: "utf8" });
    expect(help).toMatch(/project init <name>\s+create a new project \(--working-dir <existing target repo>/);
    expect(help).toMatch(/project current\s+show the resolved project: Aegis storage root \+ target working directory/);
    expect(help).toMatch(/workspace create <exec_id>\s+standalone: [^\n]*`aegis run` does not use it/);
    expect(help).toMatch(/Runs edit the project's target working directory in place \(no copy is made\)/);
  });
});

// ─── Dashboard /api/projects (compiled server) ───────────────────────────────

describe("PA-4 Dashboard project listing", () => {
  let child: ChildProcess | undefined;
  afterAll(() => { child?.kill(); });

  it("lists the target working directory from project.json, not from the request", async () => {
    execFileSync("npm", ["run", "build"], { cwd: REPO, stdio: "ignore" });
    cmdProjectInit("app", { workingDir: target });
    // A divergent global registry entry must not become the displayed target.
    const global = JSON.parse(readFileSync(join(stateRoot, "aegis.json"), "utf8"));
    global.projects.app.workingDirectory = "/tmp/not-the-target";
    writeFileSync(join(stateRoot, "aegis.json"), JSON.stringify(global));

    child = spawn(process.execPath, [DASHBOARD_BIN, "--canvas", "--no-open"], {
      cwd: scratch,
      env: { ...process.env, AEGIS_ROOT: stateRoot, AEGIS_HMAC_SECRET: "pa4-test-secret", AEGIS_DASHBOARD_TOKEN: "pa4-token" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const url = await new Promise<string>((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error("dashboard did not start")), 15_000);
      child!.stdout!.on("data", (chunk: Buffer) => {
        buf += chunk.toString();
        for (const line of buf.split("\n")) {
          try {
            const info = JSON.parse(line) as { url?: string };
            if (info.url) { clearTimeout(timer); resolve(info.url); return; }
          } catch { /* not the startup line */ }
        }
      });
    });
    const body = await new Promise<string>((resolve, reject) => {
      request(`${url}/api/projects?workingDirectory=/tmp/evil`, (res) => {
        let data = "";
        res.on("data", (c) => { data += c; });
        res.on("end", () => resolve(data));
      }).on("error", reject).end();
    });
    const app = (JSON.parse(body).projects as Array<Record<string, unknown>>).find(p => p.name === "app");
    expect(app).toMatchObject({
      workingDirectory: realpathSync(target),
      workingDirectoryStatus: "ok",
      editsInPlace: true,
    });
  }, 60_000);
});

// ─── Phases 7–13: onboarding copy ────────────────────────────────────────────

// Stage 2.2 migration: the original six documentation tests and their
// retired flow assertions are traced in HISTORY.md, "PA-4 archive migration".
// Runtime, fail-closed, credential-redaction and Dashboard assertions above/below
// are unchanged. Private Alpha launch instructions are not archive capabilities.
describe("PA-4 archive documents are truthful and consistent", () => {
  const README = read("README.md");
  const ARCHITECTURE = read("ARCHITECTURE.md");
  const SECURITY = read("SECURITY.md");
  const LIMITS = read("KNOWN_LIMITATIONS.md");
  const HISTORY = read("HISTORY.md");

  it("the archive documents build-only reproduction instead of the retired live Quick Start", () => {
    const build = README.slice(README.indexOf("## Build and inspect"), README.indexOf("## Known limitations"));
    const positions = ["npm ci --ignore-scripts", "npm run typecheck", "npm run build"].map(command => build.indexOf(command));
    expect(positions.every(p => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(build).toContain("Live execution is outside this minimal reproduction path");
    expect(build).not.toMatch(/aegis run --goal|### 6\. Start a run/);
    // Q-03: the candidate-stage sentence "Independent review and ownership confirmation remain pending" is no longer
    // pinned (it becomes false when the status changes). The invariants kept here: the README says development has
    // stopped, is not a release, states its review status, and never offers the live workflow as part of the
    // build-only reproduction path (asserted above). The full status contract lives in pa9-release-surface.test.ts.
    expect(README).toMatch(/Development (paused|stopped)/);
    expect(README).toMatch(/not a release\b(?! candidate)/i);
    // The durable counterpart of the retired "independent review ... pending" sentence: the README states its review
    // status positively - whatever review took place is not a third-party security audit.
    expect(README).toMatch(/not a third-party security audit/i);
    expect(HISTORY).toContain("Quick Start heading order");
    expect(HISTORY).toContain("retired");
  });

  it("states in-place editing and removes the false workspace deliverable claim", () => {
    expect(README).toMatch(/Aegis edits your repository in place/);
    expect(README).not.toContain("Deliverable code in `workspaces/`");
    for (const line of README.split("\n").filter(l => /isolated workspace/i.test(l))) {
      expect(line).toMatch(/\bno isolated workspace|Isolated workspaces \/ repository copies/);
    }
    expect(README).not.toContain("production-quality code");
    expect(README).not.toContain('"autonomy": { "level": "guarded" }');
    expect(ARCHITECTURE).toMatch(/edits your target\s+repository in place/);
    expect(ARCHITECTURE).toMatch(/edits the project's\s+target directory in place/);
    expect(LIMITS).toMatch(/no isolated workspace/i);
  });

  it("labels every verification subject truthfully in current archive documents", () => {
    for (const [name, text] of [["README.md", README], ["ARCHITECTURE.md", ARCHITECTURE], ["KNOWN_LIMITATIONS.md", LIMITS]] as const) {
      expect(text, name).toMatch(/response-only/i);
      expect(text, name).toMatch(/declared files/i);
      expect(text, name).toMatch(/captured\s+when\s+the\s+task\s+completed/i);
      for (const forbidden of [/repository verified/i, /all changes verified/i, /current files verified/i]) {
        expect(text, name).not.toMatch(forbidden);
      }
    }
    expect(README).toMatch(/This verifies a historical captured subject\. It does not establish current\s+working-tree equality\./);
    expect(ARCHITECTURE).toMatch(/Verification is bound to a declared, historical subject \(PA-8\)/);
    for (const command of ["git diff", "git diff --cached", "git status --untracked-files=all"]) expect(LIMITS).toContain(command);
  });

  it("states the environment and credential truth without inviting an API-key workaround", () => {
    expect(README).toMatch(/Exporting `ANTHROPIC_API_KEY` does \*\*not\*\*\s+authenticate a governed run/);
    for (const doc of [README, ARCHITECTURE, SECURITY, LIMITS]) {
      expect(doc).not.toContain("export ANTHROPIC_API_KEY=sk-ant-");
      expect(doc).not.toMatch(/Also\s+supported: `ANTHROPIC_API_KEY`/);
    }
    expect(SECURITY).toContain("Exported variables are not a permission override");
    expect(SECURITY).toMatch(/unapproved provider\/endpoint, credential, proxy, and loader\/runtime-injection variables are removed/);
    expect(HISTORY).toContain("No extra variables can be approved in this Alpha");
    expect(HISTORY).toContain("approved-environment binding");
  });

  it("retains historical guide provenance and maps its safety topics to actual public files", () => {
    for (const heading of ["A. Supported flow", "B. Current safety boundaries", "C. Known limitations", "D. What not to do"]) expect(HISTORY).toContain(heading);
    for (const path of ["README.md", "ARCHITECTURE.md", "SECURITY.md", "KNOWN_LIMITATIONS.md"]) {
      expect(HISTORY).toContain(path);
      expect(existsSync(join(REPO, path))).toBe(true);
    }
    for (const topic of [/gated tasks/i, /operator identity/i, /resume/i, /MoA/, /recursive agents/i, /learned routing/i]) expect(LIMITS).toMatch(topic);
    expect(SECURITY).toMatch(/Feedback and reporting/);
    expect(SECURITY).toMatch(/Do not publish credentials, personal information, or private logs/);
    expect(existsSync(join(REPO, "docs/private-alpha.md"))).toBe(false);
    expect(existsSync(join(REPO, "docs/demo.md"))).toBe(false);
  });

  it("replaces the retired demo with a target-binding example and truthful Dashboard scope", () => {
    expect(ARCHITECTURE).toContain("node bin/aegis.js project init demo --working-dir /absolute/path/to/demo-repo");
    expect(ARCHITECTURE).toContain("POST /api/runs");
    expect(ARCHITECTURE).toContain("not a live execution qualification");
    expect(ARCHITECTURE).not.toContain("dashboard run creation, and");
    expect(HISTORY).toContain("Private Alpha demo sequence");
    expect(HISTORY).toContain("retired");
  });
});

// ─── Phase 10: Dashboard truth copy ──────────────────────────────────────────

describe("PA-4 Dashboard copy", () => {
  const HTML = read("bin/dashboard.html");

  it("labels verification by its subject: the returned response", () => {
    expect(HTML).toContain("label:'Verified — response only'");
    expect(HTML).toContain("w:'Done · response verified'");
    expect(HTML).toContain("model review checked the returned response and accepted it. The repository files were not inspected.");
    expect(HTML).toContain("Response-only verification: every check here");
    expect(HTML).not.toContain("w:'Done · verified'");
    expect(HTML).not.toContain("label:'Verified', blurb");
  });

  it("renders the server-resolved target directory and never supplies it", () => {
    expect(HTML).toContain("function targetDirectoryLine(g){");
    expect(HTML).toContain("const t = g && g.targetDirectory;");
    expect(HTML).toContain("${targetDirectoryLine(app.governance)}");
    expect(HTML).toContain("function projectTargetRail(){");
    expect(HTML).not.toMatch(/targetDirectory\s*:/);
    expect(HTML).not.toMatch(/workingDirectory\s*:/);
  });
});
