/**
 * `aegis spec-reply` — the supported CLI surface for answering a run's Spec
 * Agent question. It is a transport adapter over `submitSpecReply`
 * (orchestration-runtime.ts); the domain semantics are covered in
 * spec-reply.test.ts. These tests spawn the real CLI against the compiled
 * dist/ (built before the suite, like the other dashboard/CLI process tests;
 * a per-file rebuild would race the files that do rebuild). PA-9: the Spec
 * Agent is answered by the test-only native role fixture approved through
 * `AEGIS_EXECUTOR` — a real spawned fixture process, never a model — and every
 * run binds a registered target working directory.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createNativeRoleFixture, type NativeRoleFixture } from "./test-support/native-role-fixture.js";

const ROOT = process.cwd();
const BIN = join(ROOT, "bin", "aegis.js");
const SECRET = "cli-spec-reply-test-secret";

const ASKING = JSON.stringify({ phase: "asking", questions: ["Who is the target user?", "Which storage?"] });
const ASKING_AGAIN = JSON.stringify({ phase: "asking", questions: ["Should todos sync across devices?"] });
const CONVERGED = JSON.stringify({
  phase: "converged",
  spec: { refinedGoal: "Todo API with CRUD over SQLite", acceptanceCriteria: ["CRUD works"], openQuestions: [] },
});

interface CliResult { code: number; stdout: string; stderr: string }

describe("aegis CLI: spec-reply", () => {
  let dir: string;
  let env: Record<string, string>;
  let fixture: NativeRoleFixture;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-spec-reply-cli-"));
    fixture = createNativeRoleFixture();
    env = { AEGIS_ROOT: join(dir, ".aegis"), AEGIS_HMAC_SECRET: SECRET, AEGIS_EXECUTOR: fixture.executable };
    const target = join(dir, "target");
    mkdirSync(target);
    const init = runCli(["project", "init", "spec-reply", "--working-dir", target]);
    expect(init.code, init.stderr).toBe(0);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    fixture.cleanup();
  });

  function runCli(args: string[], opts: { input?: string; stub?: string } = {}): CliResult {
    if (opts.stub !== undefined) fixture.respondStructured("spec", JSON.parse(opts.stub));
    else fixture.clear("spec");
    try {
      const stdout = execFileSync(process.execPath, [BIN, ...args], {
        cwd: dir,
        env: { ...process.env, ...env },
        encoding: "utf8",
        input: opts.input ?? "",
        stdio: ["pipe", "pipe", "pipe"],
      });
      return { code: 0, stdout, stderr: "" };
    } catch (err) {
      const e = err as { status?: number; stdout?: Buffer | string; stderr?: Buffer | string };
      return { code: e.status ?? 1, stdout: e.stdout?.toString() ?? "", stderr: e.stderr?.toString() ?? "" };
    }
  }

  function createRefiningRun(): { executionId: string; runId: string } {
    const r = runCli(["run", "--goal", "build a todo api"]);
    expect(r.code).toBe(0);
    const run = JSON.parse(r.stdout).run as Record<string, string>;
    expect(run.status).toBe("spec_refining");
    return { executionId: run.executionId as string, runId: run.id as string };
  }

  function show(executionId: string): Record<string, any> {
    const r = runCli(["spec-reply", executionId, "--show"]);
    expect(r.code, r.stderr).toBe(0);
    return JSON.parse(r.stdout);
  }

  function auditLog(): string {
    const projects = join(dir, ".aegis", "projects");
    const candidates = [join(dir, ".aegis", "audit-log.jsonl")];
    if (existsSync(projects)) for (const p of readdirSync(projects)) candidates.push(join(projects, p, "audit-log.jsonl"));
    const found = candidates.find((c) => existsSync(c));
    return found ? readFileSync(found, "utf8") : "";
  }

  function events(executionId: string): string[] {
    return auditLog().split("\n").filter(Boolean).map((l) => JSON.parse(l))
      .filter((e) => e.execution_id === executionId).map((e) => e.event as string);
  }

  it("--show prints the canonical projection without writing anything", () => {
    const { executionId, runId } = createRefiningRun();
    const before = auditLog();
    const view = show(executionId);
    expect(view.state).toBe("awaiting_first_question");
    expect(view.run_id).toBe(runId);
    expect(view.turn_id).toMatch(/^[0-9a-f]{64}$/);
    expect(view.next_step).toContain(`aegis spec-reply ${executionId}`);
    expect(auditLog()).toBe(before);
  });

  it("asks for the first question, then accepts a piped answer bound by --turn and shows the next question", () => {
    const { executionId } = createRefiningRun();

    const first = runCli(["spec-reply", executionId], { stub: ASKING });
    expect(first.code, first.stderr).toBe(0);
    const q1 = JSON.parse(first.stdout);
    expect(q1.accepted.kind).toBe("first_question_request");
    expect(q1.state).toBe("question_pending");
    expect(q1.questions).toEqual(["Who is the target user?", "Which storage?"]);

    const reply = runCli(["spec-reply", executionId, "--turn", q1.turn_id], { input: "Busy professionals; SQLite.\n", stub: ASKING_AGAIN });
    expect(reply.code, reply.stderr).toBe(0);
    const q2 = JSON.parse(reply.stdout);
    expect(q2.accepted).toEqual({ turn_id: q1.turn_id, kind: "answer", round: 0 });
    expect(q2.state).toBe("question_pending");
    expect(q2.questions).toEqual(["Should todos sync across devices?"]);
    expect(q2.turn_id).not.toBe(q1.turn_id);
  });

  it("refuses a piped answer that does not name its question, without writing", () => {
    const { executionId } = createRefiningRun();
    runCli(["spec-reply", executionId], { stub: ASKING });
    const before = auditLog();
    const r = runCli(["spec-reply", executionId], { input: "an answer\n", stub: ASKING_AGAIN });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("--turn");
    expect(auditLog()).toBe(before);
  });

  it("refuses a stale turn deterministically and advances nothing", () => {
    const { executionId } = createRefiningRun();
    const q1 = JSON.parse(runCli(["spec-reply", executionId], { stub: ASKING }).stdout);
    const answered = runCli(["spec-reply", executionId, "--turn", q1.turn_id], { input: "first\n", stub: ASKING_AGAIN });
    expect(answered.code, answered.stderr).toBe(0);
    const before = auditLog();

    const stale = runCli(["spec-reply", executionId, "--turn", q1.turn_id], { input: "meant for Q1\n", stub: ASKING_AGAIN });
    expect(stale.code).toBe(1);
    expect(stale.stderr).toContain("SPEC_TURN_STALE");
    expect(auditLog()).toBe(before);
  });

  it("maps invalid input to the canonical error codes", () => {
    const { executionId } = createRefiningRun();
    const q1 = JSON.parse(runCli(["spec-reply", executionId], { stub: ASKING }).stdout);
    const before = auditLog();

    const empty = runCli(["spec-reply", executionId, "--turn", q1.turn_id], { input: "   \n", stub: ASKING_AGAIN });
    expect(empty.stderr).toContain("SPEC_ANSWER_EMPTY");
    const big = runCli(["spec-reply", executionId, "--turn", q1.turn_id], { input: "x".repeat(4001), stub: ASKING_AGAIN });
    expect(big.stderr).toContain("SPEC_ANSWER_TOO_LARGE");
    const badTurn = runCli(["spec-reply", executionId, "--turn", "nope"], { input: "ok\n", stub: ASKING_AGAIN });
    expect(badTurn.stderr).toContain("SPEC_TURN_INVALID");
    const argvAnswer = runCli(["spec-reply", executionId, "--turn", q1.turn_id, "answer in argv"], { stub: ASKING_AGAIN });
    expect(argvAnswer.code).toBe(1);
    expect(argvAnswer.stderr).toContain("unexpected argument");
    for (const r of [empty, big, badTurn]) expect(r.code).toBe(1);
    expect(auditLog()).toBe(before);
  });

  it("refuses invalid, unknown and cross-project execution selectors", () => {
    const { executionId } = createRefiningRun();
    expect(runCli(["spec-reply", "../evil", "--show"]).stderr).toContain("INVALID_EXECUTION_ID");
    expect(runCli(["spec-reply", "exec_nope", "--show"]).stderr).toContain("EXECUTION_NOT_FOUND");
    const other = runCli(["spec-reply", executionId, "--show", "--project", "other"]);
    expect(other.code).toBe(1);
    expect(other.stderr).toContain("EXECUTION_NOT_FOUND");
    expect(runCli(["spec-reply"]).stderr).toContain("missing execution_id");
  });

  it("reports convergence without confirming, then refuses further answers", () => {
    const { executionId, runId } = createRefiningRun();
    const q1 = JSON.parse(runCli(["spec-reply", executionId], { stub: ASKING }).stdout);
    const done = runCli(["spec-reply", executionId, "--turn", q1.turn_id], { input: "CRUD only\n", stub: CONVERGED });
    expect(done.code, done.stderr).toBe(0);
    const view = JSON.parse(done.stdout);
    expect(view.state).toBe("confirmation_ready");
    expect(view.refined_spec.refinedGoal).toBe("Todo API with CRUD over SQLite");
    expect(view.next_step).toContain(`aegis spec-confirm ${executionId}`);
    expect(view.next_step).toContain(`aegis run ${runId}`);
    expect(events(executionId)).not.toContain("SPEC_CONFIRMED");

    const again = runCli(["spec-reply", executionId, "--turn", q1.turn_id], { input: "more\n", stub: CONVERGED });
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("SPEC_NO_QUESTION_PENDING");
  });

  it("refuses a run whose spec gate is closed (cancelled)", () => {
    const { executionId, runId } = createRefiningRun();
    expect(runCli(["run", runId, "--cancel"]).code).toBe(0);
    const r = runCli(["spec-reply", executionId], { stub: ASKING });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("SPEC_NOT_REFINING");
  });

  // Twelve sequential CLI processes (plus the role fixture for each reply):
  // about 1.5 s on an idle host, measured up to 5.2 s under load, which the
  // 5 s default does not cover. The budget is per test; no assertion changes.
  it("CLI confirmation refuses premature states without writes, then confirms exactly once", () => {
    const { executionId } = createRefiningRun();
    for (const stub of [undefined, ASKING, JSON.stringify({ phase: "converged", spec: { refinedGoal: "Todo", openQuestions: ["Auth?"] } })]) {
      if (stub) {
        const view = show(executionId);
        const r = runCli(["spec-reply", executionId, ...(view.turn_id ? ["--turn", view.turn_id] : [])], { input: "SQLite", stub });
        expect(r.code, r.stderr).toBe(0);
      }
      const before = auditLog();
      const denied = runCli(["spec-confirm", executionId]);
      expect(denied.code).toBe(1);
      expect(denied.stderr).toContain("SPEC_CONFIRM_NOT_READY");
      expect(auditLog()).toBe(before);
    }
    const view = show(executionId);
    expect(runCli(["spec-reply", executionId, "--turn", view.turn_id], { input: "No auth", stub: CONVERGED }).code).toBe(0);
    expect(runCli(["spec-confirm", executionId]).code).toBe(0);
    const before = auditLog();
    expect(runCli(["spec-confirm", executionId]).code).toBe(1);
    expect(auditLog()).toBe(before);
    expect(events(executionId).filter(e => e === "SPEC_CONFIRMED")).toHaveLength(1);
  }, 20_000);

  it("CLI asks at most five times and reports exhaustion without another admission", () => {
    const { executionId } = createRefiningRun();
    let q = JSON.parse(runCli(["spec-reply", executionId], { stub: ASKING }).stdout);
    let turn = q.turn_id;
    for (let i = 1; i < 5; i++) {
      turn = q.turn_id;
      const r = runCli(["spec-reply", executionId, "--turn", turn], { input: "SQLite", stub: ASKING });
      expect(r.code, r.stderr).toBe(0); q = JSON.parse(r.stdout);
    }
    expect(q).toMatchObject({ state: "budget_exhausted", calls_used: 5, max_calls: 5 });
    const before = auditLog();
    const denied = runCli(["spec-reply", executionId, "--turn", turn], { input: "more", stub: ASKING });
    expect(denied.stderr).toContain("SPEC_BUDGET_EXHAUSTED");
    expect(auditLog()).toBe(before);
    expect(events(executionId).filter(e => e === "INVOCATION_ADMITTED")).toHaveLength(5);
    expect(events(executionId)).not.toContain("SPEC_CONFIRMED");
  });

  it("is listed in the CLI help", () => {
    const help = execFileSync(process.execPath, [BIN, "--help"], { encoding: "utf8" });
    expect(help).toContain("spec-reply <exec_id>");
  });
});
