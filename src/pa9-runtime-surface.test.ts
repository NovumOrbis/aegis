/**
 * PA-9 (PA9-A) runtime surface hardening.
 *
 *   - The former production test seams `AEGIS_TEST_DECOMPOSE_STUB` and
 *     `AEGIS_TEST_SPEC_STUB` no longer inject anything: role calls go through
 *     the approved executor, and nothing in the shipped runtime reads them.
 *   - Injected in-process adapters (library tests only) record that no process
 *     was spawned and no model was invoked.
 *   - A spawned test-native fixture is distinguishable from a provider by its
 *     approved executor identity, and receives exactly the production argv and
 *     filtered environment.
 *   - HD-4: a run that cannot bind a registered target working directory is
 *     refused in `startRun` before any Spec, Plan, or worker call; dirty Git is
 *     not a refusal; inspection, planning-only commands and cancellation stay
 *     available.
 *
 * CLI cases spawn the compiled CLI (dist/ is built before the suite).
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import { createHash } from "crypto";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AuditLog } from "./audit-log.js";
import { createRun, getRun, patchRun } from "./run-store.js";
import { cancelRun, startRun, TARGET_WORKING_DIRECTORY_REQUIRED } from "./orchestration-runtime.js";
import { contextForProject, saveProjectConfig, tryLoadProjectConfig } from "./project-context.js";
import { buildClaudeCliArgs } from "./subagent-bridge.js";
import { PLAN_AGENT_ROLE_CONTRACT } from "./planner-contract.js";
import type { DAGPlan } from "./decomposer.js";
import { createNativeRoleFixture, type NativeRoleFixture } from "./test-support/native-role-fixture.js";
import { registerTestTarget } from "./test-support/test-target.js";

const ROOT = process.cwd();
const CLI = join(ROOT, "bin", "aegis.js");
const SECRET = "pa9-runtime-surface-secret";
const GOAL = "ship the widget";

function plan(goal: string): DAGPlan {
  return {
    planVersion: 3,
    goal,
    risk_level: "L2",
    nodes: [
      { id: "n1", name: "alpha", description: "first node alpha", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100, required_capabilities: ["fileRead"] },
      { id: "n2", name: "beta", description: "second node beta", type: "implement", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 100, required_capabilities: ["fileRead", "fileWrite"], artifacts: ["package.json"] },
    ],
  } as DAGPlan;
}

const SPEC_ASKING = { phase: "asking", questions: ["Who is the target user?"] };

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) {
    try { cleanups.pop()!(); } catch { /* ignore */ }
  }
});

interface Root { dir: string; aegisRoot: string; env: Record<string, string>; fixture: NativeRoleFixture }

function freshRoot(): Root {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aegis-pa9-runtime-")));
  const fixture = createNativeRoleFixture();
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); fixture.cleanup(); });
  const aegisRoot = join(dir, ".aegis");
  return {
    dir,
    aegisRoot,
    fixture,
    env: { ...process.env as Record<string, string>, AEGIS_ROOT: aegisRoot, AEGIS_HMAC_SECRET: SECRET, AEGIS_EXECUTOR: fixture.executable },
  };
}

function cli(root: Root, args: string[], extraEnv: Record<string, string> = {}): { code: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      cwd: root.dir,
      env: { ...root.env, ...extraEnv },
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
    return { code: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { code: e.status ?? 1, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? "") };
  }
}

/** A target repository with the artifact the sample plan declares. */
function makeTarget(root: Root, name = "target"): string {
  const target = join(root.dir, name);
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "package.json"), "{}\n");
  return target;
}

function initBoundProject(root: Root, name = "pa9"): string {
  const target = makeTarget(root);
  const init = cli(root, ["project", "init", name, "--working-dir", target]);
  expect(init.code, init.stderr).toBe(0);
  return target;
}

function auditEvents(root: Root, executionId: string): Array<Record<string, any>> {
  const files = [join(root.aegisRoot, "audit-log.jsonl")];
  const projects = join(root.aegisRoot, "projects");
  if (existsSync(projects)) for (const p of readdirSync(projects)) files.push(join(projects, p, "audit-log.jsonl"));
  return files.filter(existsSync).flatMap((f) => readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)))
    .filter((e) => e.execution_id === executionId);
}

/** Every `.ts`/`.js` file of the shipped runtime surface: bin/ and non-test src/. */
function shippedRuntimeSources(): string[] {
  const out = readdirSync(join(ROOT, "bin")).filter((f) => f.endsWith(".js")).map((f) => join(ROOT, "bin", f));
  for (const f of readdirSync(join(ROOT, "src"))) {
    if (f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.startsWith("test-")) out.push(join(ROOT, "src", f));
  }
  return out;
}

beforeAll(() => {
  execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "ignore" });
}, 120000);

// ─── Test seams ──────────────────────────────────────────────────────────────

describe("PA9-A: former test role-transport environment seams are inert", () => {
  it("no shipped runtime source reads AEGIS_TEST_DECOMPOSE_STUB or AEGIS_TEST_SPEC_STUB", () => {
    for (const file of shippedRuntimeSources()) {
      const text = readFileSync(file, "utf8");
      expect(text, file).not.toContain("AEGIS_TEST_DECOMPOSE_STUB");
      expect(text, file).not.toContain("AEGIS_TEST_SPEC_STUB");
      expect(text, file).not.toContain("roleTransportFromEnvironment");
    }
    expect(readFileSync(join(ROOT, "dist", "orchestration-runtime.js"), "utf8")).not.toContain("AEGIS_TEST_");
  });

  it("1. AEGIS_TEST_DECOMPOSE_STUB no longer injects a Plan: the call reaches the approved executor", () => {
    const root = freshRoot();
    initBoundProject(root);
    // The approved executor (the fixture) has no Plan answer; the stub would.
    const r = cli(root, ["run", "--goal", GOAL, "--skip-spec"], { AEGIS_TEST_DECOMPOSE_STUB: JSON.stringify(plan(GOAL)) });
    const run = JSON.parse(r.stdout).run;
    expect(run.status).toBe("failed");
    expect(root.fixture.calls()).toEqual(["plan"]);
    const events = auditEvents(root, run.executionId).map((e) => e.event);
    expect(events).not.toContain("PLAN_CREATED");

    // `aegis decompose` (planning only) likewise asks the executor, not the variable.
    const planPath = join(root.dir, "plan.yml");
    const d = cli(root, ["decompose", "--goal", GOAL, "--plan", planPath], { AEGIS_TEST_DECOMPOSE_STUB: JSON.stringify(plan(GOAL)) });
    expect(d.code).not.toBe(0);
    expect(existsSync(planPath)).toBe(false);
    expect(root.fixture.calls()).toEqual(["plan", "plan"]);
  });

  it("2. AEGIS_TEST_SPEC_STUB no longer injects a Spec answer: the call reaches the approved executor", () => {
    const root = freshRoot();
    initBoundProject(root);
    const created = cli(root, ["run", "--goal", "build a todo api"]);
    const run = JSON.parse(created.stdout).run;
    expect(run.status).toBe("spec_refining");
    const reply = cli(root, ["spec-reply", run.executionId], { AEGIS_TEST_SPEC_STUB: JSON.stringify(SPEC_ASKING) });
    expect(root.fixture.calls()).toEqual(["spec"]);
    const events = auditEvents(root, run.executionId).map((e) => e.event);
    expect(events).not.toContain("SPEC_QUESTION");
    expect(reply.stdout).not.toContain("Who is the target user?");
  });

  it("3. with the variables set and no executor answer, no completed invocation or model provenance is recorded", () => {
    const root = freshRoot();
    initBoundProject(root);
    const r = cli(root, ["run", "--goal", GOAL, "--skip-spec"], {
      AEGIS_TEST_DECOMPOSE_STUB: JSON.stringify(plan(GOAL)),
      AEGIS_TEST_SPEC_STUB: JSON.stringify(SPEC_ASKING),
    });
    const run = JSON.parse(r.stdout).run;
    const events = auditEvents(root, run.executionId);
    expect(events.filter((e) => e.event === "INVOCATION_SETTLED" && e.business_outcome === "completed")).toEqual([]);
    expect(events.some((e) => e.event === "PLAN_CREATED")).toBe(false);
    expect(JSON.stringify(events)).not.toContain("injected_test_transport");
  });
});

describe("PA9-A: injected adapter vs native fixture vs production executor", () => {
  it("4. an injected library adapter still works and records no process and no invoked model", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aegis-pa9-injected-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const ctx = contextForProject("injected", join(dir, ".aegis"));
    registerTestTarget(ctx.root, join(dir, "target"));
    process.env.AEGIS_HMAC_SECRET = SECRET;
    const run = createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true }, GOAL);
    await startRun(ctx, run.id, { testRoleTransport: async () => JSON.stringify(plan(GOAL)) });
    const pending = getRun(ctx, run.id)!;
    expect(pending.status).toBe("waiting_for_approval");
    const events = new AuditLog(ctx.auditLogPath).read(pending.executionId);
    expect(events.find((e) => e.event === "INVOCATION_SETTLED")).toMatchObject({
      resource_outcome: "no_process_spawned",
      process_result: { kind: "injected_test_transport", ok: true },
    });
    const provenance = events.find((e) => e.event === "PLAN_CREATED")?.["invocation_provenance"] as Record<string, unknown>;
    expect(provenance.model_id_invoked).toBeUndefined();
    expect(provenance.model_id_bound).toBeTruthy();
  });

  it("5. a native fixture is a spawned process bound by its own identity, never a provider", () => {
    const root = freshRoot();
    initBoundProject(root);
    root.fixture.respondStructured("plan", plan(GOAL));
    const r = cli(root, ["run", "--goal", GOAL, "--skip-spec"]);
    const run = JSON.parse(r.stdout).run;
    expect(run.status).toBe("waiting_for_approval");
    const events = auditEvents(root, run.executionId);
    const decision = events.find((e) => e.event === "ROLE_INVOCATION_DECISION" && e.role === "plan_agent")!.role_invocation_decision;
    const fixturePath = realpathSync(root.fixture.executable);
    expect(decision.approved_executor.resolvedPath).toBe(fixturePath);
    expect(decision.approved_executor.contentSha256).toBe(createHash("sha256").update(readFileSync(fixturePath)).digest("hex"));
    // A real process ran and closed; no provider-reported identity exists.
    expect(events.find((e) => e.event === "INVOCATION_SETTLED")).toMatchObject({
      business_outcome: "completed",
      resource_outcome: "exited_and_closed",
      process_result: { kind: "adapter_returned", ok: true },
    });
    const provenance = events.find((e) => e.event === "PLAN_CREATED")!.invocation_provenance;
    expect(provenance.provider_reported_model_id).toBeUndefined();
    expect(root.fixture.calls()).toEqual(["plan"]);
  });

  it("6. the production executor path is unchanged: exact Claude CLI argv and the filtered child environment", () => {
    const root = freshRoot();
    initBoundProject(root);
    root.fixture.respondStructured("plan", plan(GOAL));
    const r = cli(root, ["run", "--goal", GOAL, "--skip-spec"], {
      AEGIS_TEST_DECOMPOSE_STUB: "ignored",
      ANTHROPIC_API_KEY: "sk-must-not-reach-the-executor",
    });
    const run = JSON.parse(r.stdout).run;
    expect(run.status).toBe("waiting_for_approval");
    const argv = root.fixture.lastArgv("plan");
    const decision = auditEvents(root, run.executionId)
      .find((e) => e.event === "ROLE_INVOCATION_DECISION" && e.role === "plan_agent")!.role_invocation_decision;
    const prompt = argv[argv.indexOf("-p") + 1]!;
    expect(argv).toEqual(buildClaudeCliArgs(prompt, [], decision.model_id_bound, {
      jsonSchema: PLAN_AGENT_ROLE_CONTRACT.json_schema,
      appendSystemPrompt: PLAN_AGENT_ROLE_CONTRACT.instructions,
      // I-03: the no-tool roles also name the built-in read tools as explicit denials.
      denyReadOnlyBuiltins: true,
    }));
    // I-03: stated literally as well, so the pin does not depend on the builder it is compared with.
    const denied = argv.flatMap((arg, index) => (argv[index - 1] === "--disallowedTools" ? [arg] : []));
    expect(denied).toEqual(["Write", "Edit", "NotebookEdit", "Bash", "WebSearch", "WebFetch", "Task", "Agent", "ToolSearch",
      "Read", "Grep", "Glob", "LS", "NotebookRead"]);
    expect(argv).not.toContain("--tools");
    // Aegis state, test variables, and provider credentials are not inherited.
    expect(root.fixture.lastEnvNames("plan")).toEqual([]);
  });
});

// ─── HD-4: unbound execution ────────────────────────────────────────────────

describe("PA9-A HD-4: unbound execution is refused", () => {
  it("13. an unbound CLI run fails closed before any role invocation, with an actionable message", () => {
    const root = freshRoot();
    root.fixture.respondStructured("plan", plan(GOAL));
    root.fixture.respondStructured("spec", SPEC_ASKING);
    // Legacy flat layout, no project.json: nothing is registered.
    const legacy = cli(root, ["run", "--goal", GOAL, "--skip-spec"]);
    expect(legacy.code).toBe(1);
    expect(legacy.stderr).toContain("aegis project init");
    expect(legacy.stderr).toContain("--working-dir");
    const run = JSON.parse(legacy.stdout).run;
    expect(run.status).toBe("failed");
    expect(run.boundWorkspace).toBeUndefined();
    expect(run.failureReason).toContain(TARGET_WORKING_DIRECTORY_REQUIRED);

    // A project initialized without --working-dir is refused the same way,
    // also for a goal that would otherwise engage spec refinement.
    expect(cli(root, ["project", "init", "nowd"]).code).toBe(0);
    const spec = cli(root, ["run", "--goal", "build a todo api"]);
    expect(spec.code).toBe(1);
    const specRun = JSON.parse(spec.stdout).run;
    expect(specRun.status).toBe("failed");
    const events = auditEvents(root, specRun.executionId).map((e) => e.event);
    expect(events).not.toContain("SPEC_STARTED");
    expect(events).not.toContain("ROLE_INVOCATION_DECISION");
    expect(root.fixture.calls()).toEqual([]);
    // Nothing fell back to the process's current directory.
    expect(existsSync(join(root.dir, "package.json"))).toBe(false);
  });

  it("15. a bound CLI run continues normally and binds the registered target", () => {
    const root = freshRoot();
    const target = initBoundProject(root);
    root.fixture.respondStructured("plan", plan(GOAL));
    const r = cli(root, ["run", "--goal", GOAL, "--skip-spec"]);
    expect(r.code, r.stderr).toBe(0);
    const run = JSON.parse(r.stdout).run;
    expect(run.status).toBe("waiting_for_approval");
    expect(run.boundWorkspace).toBe(realpathSync(target));
  });

  it("16. a persisted binding survives a later project configuration change", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aegis-pa9-rebind-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    process.env.AEGIS_HMAC_SECRET = SECRET;
    const ctx = contextForProject("rebind", join(dir, ".aegis"));
    const first = registerTestTarget(ctx.root, join(dir, "first"));
    const run = createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true }, GOAL);
    await startRun(ctx, run.id, { testRoleTransport: async () => JSON.stringify(plan(GOAL)) });
    expect(getRun(ctx, run.id)!.boundWorkspace).toBe(first);

    const config = tryLoadProjectConfig(ctx)!;
    saveProjectConfig(ctx, { ...config, workingDirectory: join(dir, "missing-second") });
    await startRun(ctx, run.id, { testRoleTransport: async () => JSON.stringify(plan(GOAL)) });
    const after = getRun(ctx, run.id)!;
    expect(after.boundWorkspace).toBe(first);
    expect(after.status).toBe("waiting_for_approval");
  });

  it("18. inspection and planning-only commands stay available without a registered target", () => {
    const root = freshRoot();
    const refused = cli(root, ["run", "--goal", GOAL, "--skip-spec"]);
    const runId = JSON.parse(refused.stdout).run.id as string;
    const status = cli(root, ["run", runId, "--status"]);
    expect(status.code, status.stderr).toBe(0);
    expect(JSON.parse(status.stdout).run.status).toBe("failed");

    root.fixture.respondStructured("plan", plan(GOAL));
    const planPath = join(root.dir, "plan.yml");
    const decompose = cli(root, ["decompose", "--goal", GOAL, "--plan", planPath]);
    expect(decompose.code, decompose.stderr).toBe(0);
    expect(decompose.stdout).toContain("Planning only");
    expect(statSync(planPath).isFile()).toBe(true);
  });

  it("19. cancellation is not blocked for a run that never bound a target", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aegis-pa9-cancel-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    process.env.AEGIS_HMAC_SECRET = SECRET;
    const ctx = contextForProject("cancel", join(dir, ".aegis"));
    const run = createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true }, GOAL);
    patchRun(ctx, run.id, { executionId: "exec_pa9cancel01" });
    const result = await cancelRun(ctx, run.id);
    expect(result.status).toBe("cancelled");
    expect(getRun(ctx, run.id)!.boundWorkspace).toBeUndefined();
  });
});


describe("PA-9 Corrective R1 target root permissions", () => {
  // POSIX non-root permission semantics are required for an actual EACCES case.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0).each([
    { mode: 0, skipSpec: false }, { mode: 0, skipSpec: true }, { mode: 0o400, skipSpec: false },
  ])(
    "refuses a root lacking read/search access before Spec, Plan or worker (mode=$mode, skipSpec=$skipSpec)", async ({ mode, skipSpec }) => {
      const dir = mkdtempSync(join(tmpdir(), "aegis-pa9-unreadable-"));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      process.env.AEGIS_HMAC_SECRET = SECRET;
      const ctx = contextForProject("unreadable", join(dir, ".aegis"));
      const target = registerTestTarget(ctx.root, join(dir, "target"));
      let roleCalls = 0;
      let workerCalls = 0;
      chmodSync(target, mode);
      try {
        expect(statSync(target).isDirectory()).toBe(true);
        expect(realpathSync(target)).toBe(target);
        // Establish genuine permission denial, not a mocked runtime outcome.
        expect(() => accessSync(target, constants.R_OK | constants.X_OK)).toThrowError(expect.objectContaining({ code: "EACCES" }));
        if (mode === 0o400) {
          // Read access alone cannot satisfy workspace search access.
          expect(() => accessSync(target, constants.R_OK)).not.toThrow();
          expect(() => accessSync(target, constants.X_OK)).toThrowError(expect.objectContaining({ code: "EACCES" }));
        } else {
          expect(() => readdirSync(target)).toThrowError(expect.objectContaining({ code: "EACCES" }));
        }
        const run = createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent", skipSpec }, "build a todo api");
        await startRun(ctx, run.id, {
          testRoleTransport: async () => { roleCalls += 1; throw new Error("unexpected Spec/Plan invocation"); },
          testExecutorTransport: async () => { workerCalls += 1; throw new Error("unexpected worker invocation"); },
        });
        const after = getRun(ctx, run.id)!;
        expect(after.status).toBe("failed");
        expect(after.boundWorkspace).toBeUndefined();
        expect(after.failureReason).toContain(TARGET_WORKING_DIRECTORY_REQUIRED);
        expect(after.failureReason).toContain("not readable/searchable by the current runtime user");
        expect(roleCalls).toBe(0);
        expect(workerCalls).toBe(0);
        const events = new AuditLog(ctx.auditLogPath).read(after.executionId);
        for (const forbidden of ["SPEC_STARTED", "SPEC_SKIPPED", "PLAN_CREATED", "NODE_STARTED", "ROLE_INVOCATION_DECISION"]) {
          expect(events.map((e) => e.event), forbidden).not.toContain(forbidden);
        }
        expect(events.find((e) => e.event === "ABORTED")).toMatchObject({ policy_deny_code: TARGET_WORKING_DIRECTORY_REQUIRED });
      } finally {
        chmodSync(target, 0o700);
      }
    },
  );
});
