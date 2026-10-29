/**
 * TEST-ONLY native role fixture (PA-9).
 *
 * Replaces the removed production environment seams (`AEGIS_TEST_SPEC_STUB`,
 * `AEGIS_TEST_DECOMPOSE_STUB`). Tests that need a compiled CLI, a spawned
 * `aegis run` child, or a dashboard HTTP server approve this executable through
 * `AEGIS_EXECUTOR` — the supported executor selection input at capture time —
 * so the product drives its real production path end to end: identity capture,
 * pre-spawn revalidation, the approved child environment, and a real process
 * spawn with the exact `claude -p` argv.
 *
 * Three different things, never to be confused:
 *
 *   INJECTED ADAPTER     — library tests pass `testRoleTransport` /
 *                          `testExecutorTransport` programmatically; no process
 *                          is spawned.
 *   TEST NATIVE FIXTURE  — this file: a real process is spawned, but it is a
 *                          local fixture binary, not a model provider. It makes
 *                          no network request and reports no model identity.
 *   PRODUCTION EXECUTOR  — the operator's approved `claude` binary.
 *
 * The fixture is compiled as a NATIVE image: script executors (`#!`) are not an
 * authorized executor class (HD-B2-4), and the production `claude` CLI is
 * likewise a native image. It is distinguishable from any provider executor by
 * its approved identity (absolute path and SHA-256 digest), which every role
 * call records as `executor_identity_digest`.
 *
 * The response directory is compiled into the binary, because the approved
 * child environment deliberately strips `AEGIS_*` variables. The fixture picks
 * its role from the structured `-p` prompt the adapter serializes, appends the
 * role to `calls.log`, records its argv and the names of any `AEGIS_*` /
 * `ANTHROPIC_*` variables it can see, and prints `<role>.out` verbatim (exit 3
 * when no response is configured for that role).
 *
 * A worker can also be scripted as a tool-using agent: `respondWorkerTranscript`
 * makes it print a stream-json transcript (the `--output-format stream-json`
 * shape the F8 ledger reads), and `workerWrites` makes it write files relative
 * to its working directory before answering — the target directory the run
 * binds. Paths are refused when absolute or containing `..`; nothing else on
 * disk is touched. The worker also records its working directory in
 * `worker.cwd`.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type NativeFixtureRole = "spec" | "plan" | "judge" | "worker";

export interface NativeRoleFixture {
  /** Absolute path of the compiled fixture; pass it as `AEGIS_EXECUTOR`. */
  readonly executable: string;
  /** Directory holding the compiled binary, responses, and the call log. */
  readonly dir: string;
  /** Respond to a structured role (spec/plan/judge) with this JSON value. */
  respondStructured(role: Exclude<NativeFixtureRole, "worker">, value: unknown): void;
  /** Respond to a worker (task executor) call with this result text. */
  respondWorker(text: string): void;
  /** Respond to a worker call with these stream-json lines (one JSON value per line). */
  respondWorkerTranscript(lines: readonly unknown[]): void;
  /**
   * Make worker calls write these files (relative path → content) into their cwd —
   * every worker call, or only those whose `-p` prompt contains `whenPromptContains`.
   */
  workerWrites(files: Readonly<Record<string, string>>, whenPromptContains?: string): void;
  /** The `-p` prompt of every judge call so far, in spawn order. */
  judgePrompts(): string[];
  /** The working directory of the latest worker call, if any. */
  lastWorkerCwd(): string | null;
  /** Stop responding for a role: the next call for it exits non-zero. */
  clear(role: NativeFixtureRole): void;
  /** Roles of every fixture process spawned so far, in spawn order. */
  calls(): NativeFixtureRole[];
  /** The exact argv (without argv[0]) of the latest call for `role`. */
  lastArgv(role: NativeFixtureRole): string[];
  /** The exact argv of call `index` (0-based) among this role's calls. */
  argvOf(role: NativeFixtureRole, index: number): string[];
  /** Names of `AEGIS_*` / `ANTHROPIC_*` variables the latest `role` process saw. */
  lastEnvNames(role: NativeFixtureRole): string[];
  cleanup(): void;
}

const FIXTURE_SOURCE = String.raw`#include <stdio.h>
#include <string.h>
#include <unistd.h>

extern char **environ;

static const char *role_of(int argc, char **argv) {
  for (int i = 1; i + 1 < argc; i++) {
    if (strcmp(argv[i], "-p") == 0) {
      const char *prompt = argv[i + 1];
      if (strstr(prompt, "\"kind\":\"spec_round\"") != NULL) return "spec";
      if (strstr(prompt, "\"kind\":\"plan_request\"") != NULL) return "plan";
      if (strstr(prompt, "\"kind\":\"audit_judge\"") != NULL) return "judge";
      return "worker";
    }
  }
  return "unknown";
}

static const char *prompt_of(int argc, char **argv) {
  for (int i = 1; i + 1 < argc; i++) if (strcmp(argv[i], "-p") == 0) return argv[i + 1];
  return "";
}

/* Worker writes: write.<i>.path holds a relative path, write.<i>.data its bytes;
   write.when, if present, is a marker the worker prompt must contain. */
static int worker_writes(const char *prompt) {
  char path[4096], rel[4096];
  snprintf(path, sizeof(path), "%s/write.when", FIXTURE_DIR);
  FILE *wf = fopen(path, "rb");
  if (wf != NULL) {
    size_t m = fread(rel, 1, sizeof(rel) - 1, wf);
    fclose(wf);
    rel[m] = 0;
    if (strstr(prompt, rel) == NULL) return 0;
  }
  for (int i = 0; i < 64; i++) {
    snprintf(path, sizeof(path), "%s/write.%d.path", FIXTURE_DIR, i);
    FILE *pf = fopen(path, "rb");
    if (pf == NULL) return 0;
    size_t n = fread(rel, 1, sizeof(rel) - 1, pf);
    fclose(pf);
    rel[n] = 0;
    if (n == 0 || rel[0] == '/' || strstr(rel, "..") != NULL) {
      fprintf(stderr, "aegis native role fixture: refused write path\n");
      return 4;
    }
    snprintf(path, sizeof(path), "%s/write.%d.data", FIXTURE_DIR, i);
    FILE *df = fopen(path, "rb");
    FILE *out = fopen(rel, "wb");
    if (df == NULL || out == NULL) {
      if (df) fclose(df);
      if (out) fclose(out);
      fprintf(stderr, "aegis native role fixture: write failed\n");
      return 4;
    }
    char buffer[65536];
    size_t got;
    while ((got = fread(buffer, 1, sizeof(buffer), df)) > 0) fwrite(buffer, 1, got, out);
    fclose(df);
    fclose(out);
  }
  return 0;
}

int main(int argc, char **argv) {
  const char *role = role_of(argc, argv);
  char path[4096];
  snprintf(path, sizeof(path), "%s/calls.log", FIXTURE_DIR);
  FILE *log = fopen(path, "a");
  if (log != NULL) { fprintf(log, "%s\n", role); fclose(log); }
  /* The exact argv of the latest call for this role, NUL-separated. */
  snprintf(path, sizeof(path), "%s/%s.argv", FIXTURE_DIR, role);
  FILE *args = fopen(path, "wb");
  if (args != NULL) {
    for (int i = 1; i < argc; i++) fwrite(argv[i], 1, strlen(argv[i]) + 1, args);
    fclose(args);
  }
  /* The same argv under this call's own number (the 0-based index among this role's calls). */
  {
    int n = -1;
    snprintf(path, sizeof(path), "%s/calls.log", FIXTURE_DIR);
    FILE *cl = fopen(path, "r");
    if (cl != NULL) {
      char line[64];
      while (fgets(line, sizeof(line), cl) != NULL) {
        size_t len = strlen(line);
        if (len > 0 && line[len - 1] == '\n') line[len - 1] = 0;
        if (strcmp(line, role) == 0) n++;
      }
      fclose(cl);
    }
    snprintf(path, sizeof(path), "%s/%s.%d.argv", FIXTURE_DIR, role, n);
    FILE *numbered = fopen(path, "wb");
    if (numbered != NULL) {
      for (int i = 1; i < argc; i++) fwrite(argv[i], 1, strlen(argv[i]) + 1, numbered);
      fclose(numbered);
    }
  }
  /* Names of AEGIS_* / ANTHROPIC_* variables visible to this process. */
  snprintf(path, sizeof(path), "%s/%s.env", FIXTURE_DIR, role);
  FILE *env = fopen(path, "w");
  if (env != NULL) {
    for (char **entry = environ; *entry != NULL; entry++) {
      if (strncmp(*entry, "AEGIS_", 6) == 0 || strncmp(*entry, "ANTHROPIC_", 10) == 0) {
        const char *eq = strchr(*entry, '=');
        size_t len = eq != NULL ? (size_t)(eq - *entry) : strlen(*entry);
        fwrite(*entry, 1, len, env);
        fputc('\n', env);
      }
    }
    fclose(env);
  }
  if (strcmp(role, "judge") == 0) {
    snprintf(path, sizeof(path), "%s/judge.prompts", FIXTURE_DIR);
    FILE *jp = fopen(path, "ab");
    if (jp != NULL) { const char *p = prompt_of(argc, argv); fwrite(p, 1, strlen(p) + 1, jp); fclose(jp); }
  }
  if (strcmp(role, "worker") == 0) {
    char cwd[4096];
    snprintf(path, sizeof(path), "%s/worker.cwd", FIXTURE_DIR);
    FILE *cf = fopen(path, "w");
    if (cf != NULL) { if (getcwd(cwd, sizeof(cwd)) != NULL) fputs(cwd, cf); fclose(cf); }
    int written = worker_writes(prompt_of(argc, argv));
    if (written != 0) return written;
  }
  snprintf(path, sizeof(path), "%s/%s.out", FIXTURE_DIR, role);
  FILE *response = fopen(path, "rb");
  if (response == NULL) {
    fprintf(stderr, "aegis native role fixture: no response configured for role %s\n", role);
    return 3;
  }
  char buffer[65536];
  size_t read;
  while ((read = fread(buffer, 1, sizeof(buffer), response)) > 0) fwrite(buffer, 1, read, stdout);
  fclose(response);
  return 0;
}
`;

/** Compile a fresh fixture into its own temporary directory. Requires `cc`. */
export function createNativeRoleFixture(prefix = "aegis-native-role-fixture-"): NativeRoleFixture {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const source = join(dir, "fixture.c");
  const executable = join(dir, "claude-fixture");
  writeFileSync(source, FIXTURE_SOURCE, "utf8");
  const compiled = spawnSync(
    "cc",
    ["-O0", `-DFIXTURE_DIR=${JSON.stringify(dir)}`, "-o", executable, source],
    { encoding: "utf8" },
  );
  if (compiled.status !== 0) {
    throw new Error(
      `native role fixture requires a C compiler (cc): ${compiled.stderr ?? compiled.error}`,
    );
  }
  rmSync(source, { force: true });
  chmodSync(executable, 0o755);

  const responsePath = (role: NativeFixtureRole): string => join(dir, `${role}.out`);
  const usage = { input_tokens: 11, output_tokens: 7 };
  return {
    executable,
    dir,
    respondStructured(role, value) {
      writeFileSync(responsePath(role), JSON.stringify({ structured_output: value, usage }), "utf8");
    },
    respondWorker(text) {
      writeFileSync(responsePath("worker"), JSON.stringify({ result: text, usage }), "utf8");
    },
    respondWorkerTranscript(lines) {
      writeFileSync(responsePath("worker"), lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
    },
    workerWrites(files, whenPromptContains) {
      for (let i = 0; existsSync(join(dir, `write.${i}.path`)); i++) {
        rmSync(join(dir, `write.${i}.path`), { force: true });
        rmSync(join(dir, `write.${i}.data`), { force: true });
      }
      rmSync(join(dir, "write.when"), { force: true });
      if (whenPromptContains !== undefined) writeFileSync(join(dir, "write.when"), whenPromptContains, "utf8");
      Object.entries(files).forEach(([relative, content], i) => {
        writeFileSync(join(dir, `write.${i}.path`), relative, "utf8");
        writeFileSync(join(dir, `write.${i}.data`), content, "utf8");
      });
    },
    judgePrompts() {
      const file = join(dir, "judge.prompts");
      if (!existsSync(file)) return [];
      const raw = readFileSync(file, "utf8");
      return raw.length === 0 ? [] : raw.slice(0, -1).split("\0");
    },
    lastWorkerCwd() {
      const file = join(dir, "worker.cwd");
      return existsSync(file) ? readFileSync(file, "utf8") : null;
    },
    clear(role) {
      rmSync(responsePath(role), { force: true });
    },
    calls() {
      const log = join(dir, "calls.log");
      if (!existsSync(log)) return [];
      return readFileSync(log, "utf8").split("\n").filter(Boolean) as NativeFixtureRole[];
    },
    argvOf(role, index) {
      const file = join(dir, `${role}.${index}.argv`);
      if (!existsSync(file)) return [];
      const raw = readFileSync(file, "utf8");
      return raw.length === 0 ? [] : raw.slice(0, -1).split("\0");
    },
    lastArgv(role) {
      const file = join(dir, `${role}.argv`);
      if (!existsSync(file)) return [];
      const raw = readFileSync(file, "utf8");
      return raw.length === 0 ? [] : raw.slice(0, -1).split("\0");
    },
    lastEnvNames(role) {
      const file = join(dir, `${role}.env`);
      if (!existsSync(file)) return [];
      return readFileSync(file, "utf8").split("\n").filter(Boolean).sort();
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
