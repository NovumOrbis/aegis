/**
 * `aegis decompose` CLI (fix/release-ux). Spawned against compiled dist/,
 * mirroring bin-spec.test.ts. PA-9: the Plan role is answered by the
 * test-only native role fixture approved through `AEGIS_EXECUTOR`, so the CLI
 * spawns a real executor process through its production path; the loopback
 * server remains in place as a tripwire proving no direct provider request is
 * made.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { execFileSync, execFile } from "child_process";
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync, mkdirSync } from "fs";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "http";
import { AddressInfo } from "net";
import { tmpdir } from "os";
import { join } from "path";
import { createNativeRoleFixture, type NativeRoleFixture } from "./test-support/native-role-fixture.js";

const ROOT = process.cwd();
const BIN = join(ROOT, "bin", "aegis.js");
const SECRET = "cli-decompose-test-secret";

interface CliResult { code: number; stdout: string; stderr: string }
// Async exec, not execFileSync: the CLI under test calls back into a loopback
// HTTP server running in *this* process, so the parent's event loop must stay
// alive while the child runs — a synchronous call here would deadlock both.
function runCli(args: string[], env: Record<string, string>, cwd?: string): Promise<CliResult> {
  return new Promise((resolve) => {
    execFile(
      "node",
      [BIN, ...args],
      { env: { ...process.env, AEGIS_HMAC_SECRET: SECRET, ...env }, encoding: "utf8", ...(cwd ? { cwd } : {}) },
      (err, stdout, stderr) => {
        const code = err ? Number((err as { code?: number | string }).code ?? 1) : 0;
        resolve({ code, stdout, stderr });
      }
    );
  });
}

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;

function samplePlan(goal: string) {
  return {
    planVersion: 3,
    goal,
    risk_level: "L2",
    nodes: [
      { id: "n1", name: "research-stack", description: "research", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 500, required_capabilities: ["fileRead"] },
      { id: "n2", name: "implement-core", description: "implement", type: "implement", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 1500, required_capabilities: ["fileRead", "fileWrite"], artifacts: ["package.json"] },
    ],
  };
}

describe("aegis CLI: decompose", () => {
  let dir: string;
  let logPath: string;
  let env: Record<string, string>;
  let server: Server;
  let baseUrl: string;
  let handler: Handler;
  let requestCount: number;
  let fixture: NativeRoleFixture;

  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "ignore" });
  }, 120000);

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "aegis-decompose-root-"));
    logPath = join(dir, "audit-log.jsonl");
    requestCount = 0;
    fixture = createNativeRoleFixture();

    handler = (_req, res) => {
      res.statusCode = 404;
      res.end();
    };
    server = createServer((req, res) => {
      requestCount += 1;
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => handler(req, res, Buffer.concat(chunks).toString("utf8")));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;

    env = {
      AEGIS_ROOT: dir,
      AEGIS_AUDIT_LOG: logPath,
      AEGIS_ANTHROPIC_BASE_URL: baseUrl,
      AEGIS_EXECUTOR: fixture.executable,
      ANTHROPIC_API_KEY: "",
      ANTHROPIC_AUTH_TOKEN: "",
    };
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
    fixture.cleanup();
  });

  function respondWithPlan(planObj: unknown): void {
    fixture.respondStructured("plan", planObj);
    handler = (_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(planObj) }] }));
    };
  }

  function writeSpecFixture(execId: string, spec: Record<string, unknown>): void {
    mkdirSync(join(dir, "specs"), { recursive: true });
    const state = { executionId: execId, phase: "confirmed", spec, transcript: [], maxRounds: 5 };
    writeFileSync(join(dir, "specs", `${execId}.json`), JSON.stringify(state), { mode: 0o600 });
  }

  it("1. decomposes from --goal and prints the summary table", async () => {
    respondWithPlan(samplePlan("build a Todo API"));
    const planPath = join(dir, "plan.yml");
    const r = await runCli(["decompose", "--goal", "build a Todo API", "--plan", planPath], env);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Prepared DAG plan with 2 nodes (planning only):");
    expect(r.stdout).toContain("n1");
    expect(r.stdout).toContain("research-stack");
    expect(r.stdout).toContain("Planning only: no execution authority, human approval, or full-run provenance was created.");
    expect(r.stdout).toContain("Next planning step: aegis policy-eval");
    expect(existsSync(planPath)).toBe(true);
    expect(requestCount).toBe(0);
    // The Plan answer came from one spawned fixture process, not a provider.
    expect(fixture.calls()).toEqual(["plan"]);
  });

  it("2. decomposes from --from-spec using the confirmed spec's refinedGoal", async () => {
    fixture.respondStructured("plan", samplePlan("A REST Todo API"));
    writeSpecFixture("exec_a", {
      goal: "build a todo thing", refinedGoal: "A REST Todo API",
      scope: { included: ["CRUD"], excluded: [] }, acceptanceCriteria: ["create todo"],
      constraints: [], edgeCases: [], assumptions: [], openQuestions: [],
      confirmed: true, refinementRounds: 2, executionId: "exec_a",
    });
    const planPath = join(dir, "plan.yml");
    const r = await runCli(["decompose", "--from-spec", "exec_a", "--plan", planPath], env);
    expect(r.code).toBe(0);
    expect(existsSync(planPath)).toBe(true);
    expect(readFileSync(planPath, "utf8")).toContain("A REST Todo API");
    expect(requestCount).toBe(0);
  });

  it("3. saves the plan to .aegis/current-plan.yml by default", async () => {
    respondWithPlan(samplePlan("build a Todo API"));
    const cwd = mkdtempSync(join(tmpdir(), "aegis-decompose-cwd-"));
    try {
      const r = await runCli(["decompose", "--goal", "build a Todo API"], env, cwd);
      expect(r.code).toBe(0);
      expect(existsSync(join(cwd, ".aegis", "current-plan.yml"))).toBe(true);
      expect(requestCount).toBe(0);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("4. fails with no --goal and no --from-spec", async () => {
    const r = await runCli(["decompose"], env);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/missing goal/i);
  });

  it("5. fails when --from-spec points at an unconfirmed spec", async () => {
    writeSpecFixture("exec_b", {
      goal: "g", refinedGoal: "G",
      scope: { included: [], excluded: [] }, acceptanceCriteria: [],
      constraints: [], edgeCases: [], assumptions: [], openQuestions: ["what stack?"],
      confirmed: false, refinementRounds: 1, executionId: "exec_b",
    });
    const r = await runCli(["decompose", "--from-spec", "exec_b"], env);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/not confirmed/i);
  });
});
