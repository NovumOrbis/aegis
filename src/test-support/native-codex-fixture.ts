/**
 * TEST-ONLY native Codex CLI fixture (Codex Worker MVP).
 *
 * A compiled native executable approved through `AEGIS_CODEX_EXECUTOR`, the
 * Codex selection input at approval capture time, so a spawned `aegis run`
 * reaches it through the production path: identity capture, pre-spawn
 * revalidation, the approved child environment and a real process spawn with
 * the exact `codex exec` argv. It makes no network request and runs no model.
 *
 * Per call it appends one line to `calls.log`, stores the argv (NUL-separated)
 * in `argv.<n>`, copies the file named by a `-c model_catalog_json="<path>"`
 * argument to `catalog.<n>` (the startup catalog it was handed), then optionally sleeps `sleep` seconds, prints `out`
 * verbatim and exits with the code in `exit` (default 0). With `ignore_sigterm`
 * present it ignores SIGTERM and writes its process id to `pid`. The response
 * directory is compiled in because the approved child environment strips
 * `AEGIS_*` variables.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface NativeCodexFixture {
  readonly executable: string;
  readonly dir: string;
  /** Print these JSONL events (one JSON value per line) on every call. */
  respondEvents(events: readonly unknown[]): void;
  /** Print this exact text on every call. */
  respondRaw(text: string): void;
  /** Exit with this code after printing. */
  exitWith(code: number): void;
  /** Sleep this many seconds before printing. */
  sleepFor(seconds: number): void;
  /** Ignore SIGTERM and record the process id on every call. */
  ignoreSigterm(): void;
  /** The process id recorded by the last call made after {@link ignoreSigterm}; null if none. */
  lastPid(): number | null;
  /** Number of calls so far. */
  callCount(): number;
  /** The argv (without argv[0]) of call `index` (0-based). */
  argv(index: number): string[];
  /** The startup model catalog handed to call `index`, parsed; null if none. */
  catalog(index: number): unknown;
  cleanup(): void;
}

const SOURCE = String.raw`#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv) {
  char path[4096];
  int n = 0;
  snprintf(path, sizeof(path), "%s/ignore_sigterm", FIXTURE_DIR);
  if (access(path, F_OK) == 0) {
    signal(SIGTERM, SIG_IGN);
    snprintf(path, sizeof(path), "%s/pid", FIXTURE_DIR);
    FILE *pf = fopen(path, "w");
    if (pf != NULL) { fprintf(pf, "%d", (int)getpid()); fclose(pf); }
  }
  snprintf(path, sizeof(path), "%s/calls.log", FIXTURE_DIR);
  FILE *log = fopen(path, "r");
  if (log != NULL) { int c; while ((c = fgetc(log)) != EOF) if (c == '\n') n++; fclose(log); }
  log = fopen(path, "a");
  if (log != NULL) { fprintf(log, "codex\n"); fclose(log); }
  snprintf(path, sizeof(path), "%s/argv.%d", FIXTURE_DIR, n);
  FILE *args = fopen(path, "wb");
  if (args != NULL) {
    for (int i = 1; i < argc; i++) fwrite(argv[i], 1, strlen(argv[i]) + 1, args);
    fclose(args);
  }
  for (int i = 1; i + 1 < argc; i++) {
    const char *key = "model_catalog_json=";
    if (strcmp(argv[i], "-c") == 0 && strncmp(argv[i + 1], key, strlen(key)) == 0) {
      char src[4096];
      const char *v = argv[i + 1] + strlen(key);
      size_t len = strlen(v);
      if (len >= 2 && v[0] == '"' && v[len - 1] == '"') { v++; len -= 2; }
      if (len >= sizeof(src)) len = sizeof(src) - 1;
      memcpy(src, v, len); src[len] = 0;
      FILE *in = fopen(src, "rb");
      snprintf(path, sizeof(path), "%s/catalog.%d", FIXTURE_DIR, n);
      FILE *copy = fopen(path, "wb");
      if (in != NULL && copy != NULL) { char b[65536]; size_t g; while ((g = fread(b, 1, sizeof(b), in)) > 0) fwrite(b, 1, g, copy); }
      if (in) fclose(in);
      if (copy) fclose(copy);
    }
  }
  snprintf(path, sizeof(path), "%s/sleep", FIXTURE_DIR);
  FILE *sf = fopen(path, "r");
  if (sf != NULL) { int s = 0; if (fscanf(sf, "%d", &s) == 1 && s > 0) sleep((unsigned)s); fclose(sf); }
  snprintf(path, sizeof(path), "%s/out", FIXTURE_DIR);
  FILE *out = fopen(path, "rb");
  if (out != NULL) {
    char buffer[65536];
    size_t got;
    while ((got = fread(buffer, 1, sizeof(buffer), out)) > 0) fwrite(buffer, 1, got, stdout);
    fclose(out);
  }
  fflush(stdout);
  int code = 0;
  snprintf(path, sizeof(path), "%s/exit", FIXTURE_DIR);
  FILE *ef = fopen(path, "r");
  if (ef != NULL) { if (fscanf(ef, "%d", &code) != 1) code = 0; fclose(ef); }
  return code;
}
`;

export function createNativeCodexFixture(prefix = "aegis-native-codex-fixture-"): NativeCodexFixture {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const source = join(dir, "codex.c");
  const executable = join(dir, "codex-fixture");
  writeFileSync(source, SOURCE, "utf8");
  const compiled = spawnSync("cc", ["-O0", `-DFIXTURE_DIR=${JSON.stringify(dir)}`, "-o", executable, source], { encoding: "utf8" });
  if (compiled.status !== 0) {
    throw new Error(`native codex fixture requires a C compiler (cc): ${compiled.stderr ?? compiled.error}`);
  }
  rmSync(source, { force: true });
  chmodSync(executable, 0o755);
  return {
    executable,
    dir,
    respondEvents(events) {
      writeFileSync(join(dir, "out"), events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
    },
    respondRaw(text) {
      writeFileSync(join(dir, "out"), text, "utf8");
    },
    exitWith(code) {
      writeFileSync(join(dir, "exit"), String(code), "utf8");
    },
    sleepFor(seconds) {
      writeFileSync(join(dir, "sleep"), String(seconds), "utf8");
    },
    ignoreSigterm() {
      writeFileSync(join(dir, "ignore_sigterm"), "1", "utf8");
    },
    lastPid() {
      const file = join(dir, "pid");
      return existsSync(file) ? Number(readFileSync(file, "utf8")) : null;
    },
    callCount() {
      const log = join(dir, "calls.log");
      return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0;
    },
    argv(index) {
      const file = join(dir, `argv.${index}`);
      if (!existsSync(file)) return [];
      const raw = readFileSync(file, "utf8");
      return raw.length === 0 ? [] : raw.slice(0, -1).split("\0");
    },
    catalog(index) {
      const file = join(dir, `catalog.${index}`);
      return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as unknown : null;
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * A synthetic operator-supplied ModelInfo for the bound model, deliberately
 * carrying every tool-granting value, so a test can show the enforced entry
 * turns them off. Not a real Codex release's metadata.
 */
export function syntheticCodexModelInfo(slug: string): Record<string, unknown> {
  return {
    slug,
    display_name: slug,
    shell_type: "shell_command",
    apply_patch_tool_type: "freeform",
    experimental_supported_tools: ["test_sync_tool", "clock"],
    supports_search_tool: true,
    tool_mode: "code_mode",
    multi_agent_version: "v2",
    node_repl_disabled: false,
    web_search_tool_type: "text",
    context_window: 272000,
  };
}

/** A well-formed text-only `codex exec --json` transcript. */
export function codexTextTranscript(text: string, usage: Record<string, unknown> | null = { input_tokens: 40, cached_input_tokens: 0, output_tokens: 12, reasoning_output_tokens: 0 }): unknown[] {
  return [
    { type: "thread.started", thread_id: "0199a213-81c0-7800-8aa1-bbab2a035a53" },
    { type: "turn.started" },
    { type: "item.completed", item: { id: "item_0", type: "reasoning", text: "thinking" } },
    { type: "item.completed", item: { id: "item_1", type: "agent_message", text } },
    usage === null ? { type: "turn.completed" } : { type: "turn.completed", usage },
  ];
}
