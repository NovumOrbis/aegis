/** A real process race protecting the durable submission lock. */
import { afterEach, describe, expect, it } from "vitest";
import { fork, type ChildProcess } from "child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const WORKERS = 6;
const TRIALS = 2;
const workerPath = join(process.cwd(), "src/test-support/run-admission-race-worker.mjs");
const loaderPath = join(process.cwd(), "src/test-support/run-admission-race-loader.mjs");
const roots: string[] = [];

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

type Result = { created: boolean; runId: string; executionId: string };
type Worker = { child: ChildProcess; ready: Promise<void>; result: Promise<Result> };

function startWorker(root: string, submissionId: string): Worker {
  const child = fork(workerPath, [root, submissionId], {
    execArgv: ["--loader", loaderPath],
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      NODE_ENV: "test",
    },
  });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
  let markReady!: () => void;
  let resolveResult!: (value: Result) => void;
  let rejectResult!: (reason: Error) => void;
  const ready = new Promise<void>((resolve) => { markReady = resolve; });
  const result = new Promise<Result>((resolve, reject) => { resolveResult = resolve; rejectResult = reject; });
  child.on("message", (message: unknown) => {
    const data = message as { ready?: boolean; result?: Result; error?: string };
    if (data.ready) markReady();
    if (data.result) resolveResult(data.result);
    if (data.error) rejectResult(new Error(data.error));
  });
  child.on("error", rejectResult);
  child.on("exit", (code) => {
    if (code !== 0) rejectResult(new Error(`worker exited ${code}: ${stderr}`));
  });
  return { child, ready, result };
}

describe("durable admission across independent processes", () => {
  it("admits one run, receipt, and execution id for a simultaneous first submission", async () => {
    for (let trial = 0; trial < TRIALS; trial++) {
      const root = mkdtempSync(join(tmpdir(), "aegis-admission-process-"));
      roots.push(root);
      const submissionId = String(trial + 1).repeat(32);
      const workers = Array.from({ length: WORKERS }, () => startWorker(root, submissionId));
      try {
        await Promise.all(workers.map((worker) => worker.ready));
        workers.forEach((worker) => worker.child.send("go"));
        const results = await Promise.all(workers.map((worker) => worker.result));
        const runsDir = join(root, "projects", "alpha", "runs");
        const files = readdirSync(runsDir).filter((name) => /^run_.*\.json$/.test(name));
        const records = files.map((name) => JSON.parse(readFileSync(join(runsDir, name), "utf8")) as {
          id: string; executionId?: string; admission?: { submissionId?: string };
        });
        expect(records.filter((record) => record.admission?.submissionId === submissionId)).toHaveLength(1);
        expect(records).toHaveLength(1);
        expect(new Set(records.map((record) => record.id)).size).toBe(1);
        expect(new Set(records.map((record) => record.executionId)).size).toBe(1);
        expect(records[0]?.executionId).toMatch(/^exec_[0-9a-f]{12}$/);
        expect(results.filter((result) => result.created)).toHaveLength(1);
        expect(new Set(results.map((result) => result.runId))).toEqual(new Set([records[0]?.id]));
        expect(new Set(results.map((result) => result.executionId))).toEqual(new Set([records[0]?.executionId]));
      } finally {
        workers.forEach((worker) => worker.child.kill());
      }
    }
  }, 30000);
});
