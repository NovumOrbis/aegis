/**
 * TEST-ONLY native DeepSeek ACP agent fixture (V1 Slice 1).
 *
 * A compiled native executable approved through `AEGIS_DEEPSEEK_EXECUTOR`, the
 * DeepSeek selection input at approval capture time, so a spawned `aegis run`
 * (or a library test) reaches it through the production path: identity capture,
 * pre-spawn revalidation, the approved child environment and a real process
 * spawn with the exact launch argv. It speaks just enough scripted ACP
 * (JSON-RPC over stdio, one object per line) to exercise the client. It makes no
 * network request and runs no model; it proves offline behaviour only, not
 * compatibility with any real DeepSeek build.
 *
 * Per call it appends one line to `calls.log`, stores the argv (NUL-separated)
 * in `argv.<n>` and every line the client sent in `rx.<n>`. For each client
 * request it prints the lines in `resp.<method with / as _>` (the token `@ID@`
 * becomes the request id) or a method-not-found error when none is scripted. A
 * client notification gets no answer. `exit_on` names a method on which the
 * process exits (code in `exit`, default 3) instead of answering; `sleep`
 * delays the `session/prompt` answer; `linger` makes it ignore SIGTERM, write its
 * process id to `pid` and stay alive that many seconds after stdin closes. The response directory is compiled in
 * because the approved child environment strips `AEGIS_*` variables.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type AcpFixtureMethod = "initialize" | "session/new" | "session/prompt";

export interface NativeDeepseekFixture {
  readonly executable: string;
  readonly dir: string;
  /** Script the lines printed when `method` arrives. Objects get `id: "@ID@"` semantics via {@link ACP_ID}. */
  respond(method: AcpFixtureMethod, lines: readonly unknown[]): void;
  /** A complete well-formed text turn: the agent answers `text` and ends the turn. */
  respondText(text: string, options?: { protocolVersion?: number; stopReason?: string; chunks?: readonly string[]; agentName?: string }): void;
  /** Exit with `code` (default 3) when `method` arrives instead of answering. */
  exitOn(method: AcpFixtureMethod, code?: number): void;
  /** Sleep this many seconds before answering `session/prompt`. */
  sleepFor(seconds: number): void;
  /** Ignore SIGTERM and stay alive this many seconds after stdin closes; records the process id. */
  lingerFor(seconds: number): void;
  /** The process id recorded by the last call made after {@link lingerFor}; null if none. */
  lastPid(): number | null;
  callCount(): number;
  /** The argv (without argv[0]) of call `index` (0-based). */
  argv(index: number): string[];
  /** Every JSON-RPC message the client sent in call `index`, parsed. */
  received(index: number): Array<Record<string, any>>;
  /** The prompt text the client sent in `session/prompt` of call `index`; null if none. */
  promptText(index: number): string | null;
  cleanup(): void;
}

/** Marks the response id slot in a scripted line; the fixture substitutes the request id. */
export const ACP_ID = "@ID@";

const SOURCE = String.raw`#define _GNU_SOURCE
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static char *slurp(const char *path, size_t *len) {
  FILE *f = fopen(path, "rb");
  if (f == NULL) return NULL;
  fseek(f, 0, SEEK_END);
  long size = ftell(f);
  fseek(f, 0, SEEK_SET);
  char *buffer = malloc((size_t)size + 1);
  size_t got = fread(buffer, 1, (size_t)size, f);
  fclose(f);
  buffer[got] = 0;
  if (len != NULL) *len = got;
  return buffer;
}

static void emit(const char *text, long id) {
  const char *p = text;
  while (*p) {
    if (strncmp(p, "@ID@", 4) == 0) { printf("%ld", id); p += 4; }
    else { putchar(*p); p++; }
  }
  fflush(stdout);
}

int main(int argc, char **argv) {
  char path[4096];
  int n = 0;
  int linger = 0;
  snprintf(path, sizeof(path), "%s/linger", FIXTURE_DIR);
  char *lg = slurp(path, NULL);
  if (lg != NULL && atoi(lg) > 0) {
    linger = atoi(lg);
    signal(SIGTERM, SIG_IGN);
    snprintf(path, sizeof(path), "%s/pid", FIXTURE_DIR);
    FILE *pf = fopen(path, "w");
    if (pf != NULL) { fprintf(pf, "%d", (int)getpid()); fclose(pf); }
  }
  snprintf(path, sizeof(path), "%s/calls.log", FIXTURE_DIR);
  FILE *log = fopen(path, "r");
  if (log != NULL) { int c; while ((c = fgetc(log)) != EOF) if (c == '\n') n++; fclose(log); }
  log = fopen(path, "a");
  if (log != NULL) { fprintf(log, "deepseek\n"); fclose(log); }
  snprintf(path, sizeof(path), "%s/argv.%d", FIXTURE_DIR, n);
  FILE *args = fopen(path, "wb");
  if (args != NULL) {
    for (int i = 1; i < argc; i++) fwrite(argv[i], 1, strlen(argv[i]) + 1, args);
    fclose(args);
  }
  snprintf(path, sizeof(path), "%s/rx.%d", FIXTURE_DIR, n);
  FILE *rx = fopen(path, "ab");

  char *line = NULL;
  size_t cap = 0;
  ssize_t got;
  while ((got = getline(&line, &cap, stdin)) > 0) {
    if (rx != NULL) { fwrite(line, 1, (size_t)got, rx); fflush(rx); }
    char *m = strstr(line, "\"method\":\"");
    if (m == NULL) continue;
    m += 10;
    char method[128];
    size_t k = 0;
    while (m[k] != 0 && m[k] != '"' && k < sizeof(method) - 1) { method[k] = m[k]; k++; }
    method[k] = 0;
    char *idp = strstr(line, "\"id\":");
    if (idp == NULL || idp > m) continue;
    long id = strtol(idp + 5, NULL, 10);

    snprintf(path, sizeof(path), "%s/exit_on", FIXTURE_DIR);
    char *exit_on = slurp(path, NULL);
    if (exit_on != NULL && strcmp(exit_on, method) == 0) {
      int code = 3;
      snprintf(path, sizeof(path), "%s/exit", FIXTURE_DIR);
      char *ec = slurp(path, NULL);
      if (ec != NULL) code = atoi(ec);
      return code;
    }
    if (strcmp(method, "session/prompt") == 0) {
      snprintf(path, sizeof(path), "%s/sleep", FIXTURE_DIR);
      char *sl = slurp(path, NULL);
      if (sl != NULL && atoi(sl) > 0) sleep((unsigned)atoi(sl));
    }
    char file[160];
    size_t j = 0;
    for (size_t i = 0; method[i] != 0 && j < sizeof(file) - 1; i++) file[j++] = method[i] == '/' ? '_' : method[i];
    file[j] = 0;
    snprintf(path, sizeof(path), "%s/resp.%s", FIXTURE_DIR, file);
    char *response = slurp(path, NULL);
    if (response == NULL) {
      printf("{\"jsonrpc\":\"2.0\",\"id\":%ld,\"error\":{\"code\":-32601,\"message\":\"no scripted response\"}}\n", id);
      fflush(stdout);
    } else {
      emit(response, id);
    }
  }
  if (linger > 0) sleep((unsigned)linger);
  return 0;
}
`;

export function createNativeDeepseekFixture(prefix = "aegis-native-deepseek-fixture-"): NativeDeepseekFixture {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const source = join(dir, "deepseek.c");
  const executable = join(dir, "deepseek-fixture");
  writeFileSync(source, SOURCE, "utf8");
  const compiled = spawnSync("cc", ["-O0", `-DFIXTURE_DIR=${JSON.stringify(dir)}`, "-o", executable, source], { encoding: "utf8" });
  if (compiled.status !== 0) {
    throw new Error(`native deepseek fixture requires a C compiler (cc): ${compiled.stderr ?? compiled.error}`);
  }
  rmSync(source, { force: true });
  chmodSync(executable, 0o755);
  const respFile = (method: string): string => join(dir, `resp.${method.replace(/\//g, "_")}`);
  const fixture: NativeDeepseekFixture = {
    executable,
    dir,
    respond(method, lines) {
      writeFileSync(respFile(method), lines.map((line) => JSON.stringify(line).replace(JSON.stringify(ACP_ID), ACP_ID)).join("\n") + "\n", "utf8");
    },
    respondText(text, options = {}) {
      const chunks = options.chunks ?? [text];
      fixture.respond("initialize", [{ jsonrpc: "2.0", id: ACP_ID, result: { protocolVersion: options.protocolVersion ?? 1, agentCapabilities: {}, authMethods: [], agentInfo: { name: options.agentName ?? "aegis-offline-acp-fixture", version: "1" } } }]);
      fixture.respond("session/new", [{ jsonrpc: "2.0", id: ACP_ID, result: { sessionId: "sess_fixture" } }]);
      fixture.respond("session/prompt", [
        ...chunks.map((chunk) => ({
          jsonrpc: "2.0", method: "session/update",
          params: { sessionId: "sess_fixture", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } } },
        })),
        { jsonrpc: "2.0", id: ACP_ID, result: { stopReason: options.stopReason ?? "end_turn" } },
      ]);
    },
    exitOn(method, code = 3) {
      writeFileSync(join(dir, "exit_on"), method, "utf8");
      writeFileSync(join(dir, "exit"), String(code), "utf8");
    },
    sleepFor(seconds) {
      writeFileSync(join(dir, "sleep"), String(seconds), "utf8");
    },
    lingerFor(seconds) {
      writeFileSync(join(dir, "linger"), String(seconds), "utf8");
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
    received(index) {
      const file = join(dir, `rx.${index}`);
      if (!existsSync(file)) return [];
      return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, any>);
    },
    promptText(index) {
      const prompt = fixture.received(index).find((message) => message["method"] === "session/prompt");
      const block = prompt?.["params"]?.["prompt"]?.[0];
      return typeof block?.["text"] === "string" ? block["text"] : null;
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return fixture;
}
