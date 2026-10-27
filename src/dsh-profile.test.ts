/**
 * DeepSeek Harness rc.3 restricted Profiles — static configuration only. Nothing here runs dsh;
 * the "dump" a Profile is checked against is composed in the test from the pinned row inventory
 * and the rendered overlay, and the preflight runs a fixture that prints one. A pass proves the
 * rendering and the checker, never that a real dsh boots with it or removes the tools.
 */
import { afterEach, describe, expect, it } from "vitest";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  DSH_ACCOUNT_PROVIDER,
  DSH_ALWAYS_DISABLED_ROWS,
  DSH_MAX_OUTPUT_TOKENS,
  DSH_PINNED_VERSION,
  DSH_PROFILES,
  DSH_RC3_ROWS,
  DSH_TOOL_ROWS,
  dshPreflight,
  dshProfileFromId,
  dshProfileId,
  parseDshDump,
  persistentDshHomeProblem,
  prepareDshLaunch,
  renderDshOverlay,
  validateDshDump,
  verifyDshEntry,
  type DshOverlayParams,
  type DshProfile,
} from "./dsh-profile.js";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";
import { createNativeCodexFixture, type NativeCodexFixture } from "./test-support/native-codex-fixture.js";
import { baseRows, compose, composedDump, createFakeDshPackage, dumpText, type DumpRow, type FakeDshPackage } from "./test-support/dsh-dump.js";

const PARAMS: DshOverlayParams = { provider: "deepseek-account", model: "deepseek-v4-flash", workspace: "/work/space" };
const PROFILES: readonly DshProfile[] = ["text_consult", "review", "implement"];

type Row = DumpRow;
const dump = dumpText;
const composed = (profile: DshProfile, params: DshOverlayParams = PARAMS): string => composedDump(profile, params);

describe("the pinned rc.3 inventory and Profile definitions", () => {
  it("names the pinned release and every row once", () => {
    expect(DSH_PINNED_VERSION).toBe("dsh-v0.2.1-rc.3");
    const ids = DSH_RC3_ROWS.map(([id]) => id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBe(98);
    for (const id of [...DSH_TOOL_ROWS, ...DSH_ALWAYS_DISABLED_ROWS, "sandbox-policy", "approval", "acp"]) expect(ids, id).toContain(id);
    expect(new Map(DSH_RC3_ROWS).get("tool-fs")).toBe("@deepseek-ai/dsh-tool-fs");
    expect(new Map(DSH_RC3_ROWS).get("acp")).toBe("@deepseek-ai/dsh-acp");
  });
  it("no Profile enables a shell, and only Implement may write", () => {
    for (const profile of PROFILES) {
      const spec = DSH_PROFILES[profile];
      for (const shell of ["tool-bash", "tool-pwsh", "tool-jobs", "tool-web", "tool-subagent", "tool-workflow", "mcp-resources", "tool-skill"]) expect(spec.toolRows).not.toContain(shell);
      expect(spec.sandboxMode).toBe(profile === "implement" ? "workspace-write" : "read-only");
      expect(spec.acpToolKinds.includes("edit")).toBe(profile === "implement");
      expect(spec.acpToolKinds).not.toContain("execute");
      expect(spec.acpToolKinds).not.toContain("fetch");
    }
    expect(DSH_PROFILES.text_consult.toolRows).toEqual([]);
    expect(DSH_PROFILES.text_consult.acpToolKinds).toEqual([]);
  });
  it("Profile ids round-trip and carry the pinned version", () => {
    for (const profile of PROFILES) {
      expect(dshProfileId(profile)).toBe(`dsh-v0.2.1-rc.3/${profile}`);
      expect(dshProfileFromId(dshProfileId(profile))).toBe(profile);
    }
    expect(dshProfileFromId("dsh-v0.2.1-rc.3/danger")).toBeNull();
    expect(dshProfileFromId("dsh-v0.2.0/review")).toBeNull();
  });
});

describe("the overlay", () => {
  it.each(PROFILES)("%s: disables every tool row the Profile does not allow and pins literals", (profile) => {
    const overlay = renderDshOverlay(DSH_PROFILES[profile], PARAMS);
    const parsed = parseDshDump(overlay);
    expect(parsed.ok).toBe(true);
    const disabled = (parsed as { entries: Array<{ id: string; disabled: unknown }> }).entries.filter((e) => e.disabled === true).map((e) => e.id);
    for (const id of DSH_TOOL_ROWS) expect(disabled.includes(id), id).toBe(!DSH_PROFILES[profile].toolRows.includes(id));
    for (const id of DSH_ALWAYS_DISABLED_ROWS) expect(disabled).toContain(id);
    expect(overlay).toContain(`mode: ${DSH_PROFILES[profile].sandboxMode}`);
    expect(overlay).toContain('workspaceRoot: "/work/space"');
    expect(overlay).toContain("policy: ask");
    expect(overlay).toContain("provider: deepseek-account");
    expect(overlay).toContain("model: deepseek-v4-flash");
    expect(overlay).not.toContain("!!js");
    expect(overlay).not.toContain("danger-full-access");
    expect(overlay).not.toContain("never");
  });
  it.each(PROFILES)("%s: runs on the account route with no retry, a small output cap, and session-log upload off", (profile) => {
    const overlay = renderDshOverlay(DSH_PROFILES[profile], PARAMS);
    expect(DSH_ACCOUNT_PROVIDER).toBe("deepseek-account");
    expect(overlay).toContain("- id: session-log-deepseek\n  config:\n    enabled: false");
    expect(overlay).toContain(`- id: llm-deepseek-account\n  config:\n    maxTokens: ${DSH_MAX_OUTPUT_TOKENS}\n    reasoningEffort: low\n    retryPolicy:\n      mode: normal\n      maxRetries: 0`);
    // Rows deliberately left alone: the log plugin is configured, not disabled; the gateway's access control,
    // feedback, the API-key route and the OTel service keep their shipped state.
    const parsed = parseDshDump(overlay) as { entries: Array<{ id: string; disabled: unknown }> };
    for (const id of ["session-log-deepseek", "llm-deepseek-account", "remote-access", "command-feedback", "llm-deepseek", "otel"]) {
      expect(parsed.entries.find((e) => e.id === id)?.disabled ?? false, id).not.toBe(true);
    }
    for (const id of ["remote-access", "command-feedback", "llm-deepseek", "otel"]) expect(overlay).not.toContain(`- id: ${id}\n`);
  });
  it("refuses any provider but the account route, and a missing model", () => {
    expect(() => renderDshOverlay(DSH_PROFILES.review, { ...PARAMS, provider: "deepseek-official" })).toThrow(/deepseek-account route only/);
    expect(() => renderDshOverlay(DSH_PROFILES.review, { ...PARAMS, provider: "" })).toThrow(/deepseek-account route only/);
    expect(() => renderDshOverlay(DSH_PROFILES.review, { ...PARAMS, model: "" })).toThrow(/explicit model id/);
  });
  it("is deterministic, and quotes a workspace path that needs it", () => {
    const spec = DSH_PROFILES.implement;
    expect(renderDshOverlay(spec, PARAMS)).toBe(renderDshOverlay(spec, PARAMS));
    expect(renderDshOverlay(spec, { ...PARAMS, workspace: '/work/a "b": c#d' })).toContain('workspaceRoot: "/work/a \\"b\\": c#d"');
  });
});

describe("static check of a composed dump", () => {
  it.each(PROFILES)("accepts the %s overlay applied to the rc.3 base, as static configuration only", (profile) => {
    const result = validateDshDump(composed(profile), DSH_PROFILES[profile], PARAMS);
    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.qualification).toBe("static_configuration_only");
  });

  it.each(PROFILES)("rejects the UNPATCHED rc.3 base for %s: its default tool set and env-driven rows are not a restricted Profile", (profile) => {
    const result = validateDshDump(dump(baseRows()), DSH_PROFILES[profile], PARAMS);
    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toMatch(/tool row "tool-bash" must be disabled/);
    expect(result.problems.join("\n")).toMatch(/sandbox-policy\.mode is an expression/);
    expect(result.problems.join("\n")).toMatch(/approval\.policy is an expression/);
    expect(result.problems.join("\n")).toMatch(/session-telemetry-otel/);
  });

  it("the Profiles differ: a review tree is not an implement tree, and neither is a text tree", () => {
    expect(validateDshDump(composed("review"), DSH_PROFILES.implement, PARAMS).ok).toBe(false);
    expect(validateDshDump(composed("implement"), DSH_PROFILES.review, PARAMS).ok).toBe(false);
    expect(validateDshDump(composed("review"), DSH_PROFILES.text_consult, PARAMS).problems.join("\n")).toMatch(/tool row "tool-fs" must be disabled for text_consult but is enabled/);
    expect(validateDshDump(composed("text_consult"), DSH_PROFILES.review, PARAMS).problems.join("\n")).toMatch(/must be enabled for review but is disabled/);
  });

  const mutate = (profile: DshProfile, fn: (rows: Row[]) => Row[]) =>
    validateDshDump(dump(fn(compose(baseRows(), renderDshOverlay(DSH_PROFILES[profile], PARAMS)))), DSH_PROFILES[profile], PARAMS);

  it.each([
    ["session-log upload left on", (rows: Row[]) => rows.map((r) => (r.id === "session-log-deepseek" ? { ...r, config: ["    enabled: true"] } : r)), /session-log-deepseek\.enabled is "true", not "false"/],
    ["session-log config dropped", (rows: Row[]) => rows.map((r) => (r.id === "session-log-deepseek" ? { id: r.id, name: r.name } : r)), /session-log-deepseek\.enabled is absent/],
    ["retries restored", (rows: Row[]) => rows.map((r) => (r.id === "llm-deepseek-account" ? { ...r, config: ["    maxTokens: 4096", "    reasoningEffort: low", "    retryPolicy:", "      mode: normal", "      maxRetries: 5"] } : r)), /llm-deepseek-account\.maxRetries is "5", not "0"/],
    ["retry config dropped", (rows: Row[]) => rows.map((r) => (r.id === "llm-deepseek-account" ? { id: r.id, name: r.name } : r)), /llm-deepseek-account\.maxRetries is absent/],
    ["a large output cap", (rows: Row[]) => rows.map((r) => (r.id === "llm-deepseek-account" ? { ...r, config: ["    maxTokens: 256000", "    reasoningEffort: low", "    retryPolicy:", "      mode: normal", "      maxRetries: 0"] } : r)), /llm-deepseek-account\.maxTokens is "256000", not "4096"/],
    ["retry made unlimited", (rows: Row[]) => rows.map((r) => (r.id === "llm-deepseek-account" ? { ...r, config: ["    maxTokens: 4096", "    reasoningEffort: low", "    retryPolicy:", "      mode: always"] } : r)), /llm-deepseek-account\.mode is "always", not "normal"/],
    ["the API-key route named as provider", (rows: Row[]) => rows.map((r) => (r.id === "acp" ? { ...r, config: ["    provider: deepseek-official", "    model: deepseek-v4-flash"] } : r)), /acp\.provider is "deepseek-official", not "deepseek-account"/],
  ])("rejects %s", (_name, fn, message) => {
    const result = mutate("review", fn);
    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toMatch(message);
  });
  it("a params provider other than the account route is itself a problem", () => {
    const result = validateDshDump(composed("review"), DSH_PROFILES.review, { ...PARAMS, provider: "deepseek-official" });
    expect(result.problems.join("\n")).toMatch(/the provider must be deepseek-account/);
  });
  it("reads a long value the way the real dump prints it: folded onto the next line, still checked", () => {
    const folded = (root: string) => mutate("implement", (rows) =>
      rows.map((r) => (r.id === "sandbox-policy" ? { ...r, config: ["    mode: workspace-write", "    workspaceRoot: >-", `      ${root}`] } : r)));
    expect(folded("/work/space").problems).toEqual([]);
    expect(folded("/").problems.join("\n")).toMatch(/sandbox-policy\.workspaceRoot is "\/"/);
  });

  it.each([
    ["a tool row re-enabled", (rows: Row[]) => rows.map((r) => (r.id === "tool-bash" ? { ...r, disabled: "false" } : r)), /tool row "tool-bash" must be disabled for implement but is enabled/],
    ["a tool row left to an expression", (rows: Row[]) => rows.map((r) => (r.id === "tool-web" ? { ...r, disabled: "!!js process.env.X" } : r)), /tool row "tool-web".*expression/],
    ["a sandbox escalated to danger-full-access", (rows: Row[]) => rows.map((r) => (r.id === "sandbox-policy" ? { ...r, config: ["    mode: danger-full-access", '    workspaceRoot: "/work/space"'] } : r)), /sandbox-policy\.mode is "danger-full-access", not "workspace-write"/],
    ["approval made to never ask", (rows: Row[]) => rows.map((r) => (r.id === "approval" ? { ...r, config: ["    policy: never"] } : r)), /approval\.policy is "never", not "ask"/],
    ["the workspace root moved", (rows: Row[]) => rows.map((r) => (r.id === "sandbox-policy" ? { ...r, config: ["    mode: workspace-write", '    workspaceRoot: "/"'] } : r)), /sandbox-policy\.workspaceRoot is "\/"/],
    ["the model changed", (rows: Row[]) => rows.map((r) => (r.id === "acp" ? { ...r, config: ["    provider: deepseek-account", "    model: deepseek-v4-pro"] } : r)), /acp\.model is "deepseek-v4-pro"/],
    ["an unknown extra plugin row inserted by another layer", (rows: Row[]) => [...rows, { id: "turtle-ui", name: "turtle-ui" }], /unknown row "turtle-ui"/],
    ["a known id mounting another module", (rows: Row[]) => rows.map((r) => (r.id === "tool-fs" ? { ...r, name: "evil-tool-fs" } : r)), /row "tool-fs" mounts evil-tool-fs, not @deepseek-ai\/dsh-tool-fs/],
    ["a required row missing", (rows: Row[]) => rows.filter((r) => r.id !== "tool-fs"), /required tool row "tool-fs" is missing/],
    ["a row listed twice", (rows: Row[]) => [...rows, { ...rows[0]! }], /appears more than once/],
    ["telemetry left on", (rows: Row[]) => rows.map((r) => (r.id === "session-telemetry-otel" ? { ...r, disabled: "false" } : r)), /session-telemetry-otel.*must be disabled/],
  ])("rejects %s", (_name, fn, message) => {
    const result = mutate("implement", fn);
    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toMatch(message);
  });

  it("refuses a dump it cannot read rather than guessing", () => {
    for (const text of ["", "# only a comment\n", "insert:\n  - id: x\n", "key: value\n- id: a\n", "  - id: a\n"]) {
      const result = validateDshDump(text, DSH_PROFILES.review, PARAMS);
      expect(result.ok).toBe(false);
      expect(result.problems[0]).toMatch(/could not be read/);
    }
  });
});

describe("launch", () => {
  describe("a dedicated persistent DSH_HOME", () => {
    const made: string[] = [];
    const dir = (mode = 0o700): string => { const d = realpathSync(mkdtempSync(join(tmpdir(), "aegis-persist-"))); chmodSync(d, mode); made.push(d); return d; };
    afterEach(() => { for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true }); });

    it("is used as DSH_HOME, and cleanup removes the overlay but never the home or what is in it", () => {
      const home = dir(), ws = dir();
      writeFileSync(join(home, "sentinel"), "stays");
      const launch = prepareDshLaunch(DSH_PROFILES.review, { ...PARAMS, workspace: ws }, { dshHome: home });
      expect(launch.env).toEqual({ DSH_HOME: home });
      expect(existsSync(launch.overlayPath)).toBe(true);
      launch.cleanup();
      expect(existsSync(launch.overlayPath)).toBe(false);
      expect(readFileSync(join(home, "sentinel"), "utf8")).toBe("stays");
    });
    it.each([
      ["a relative path", () => ["rel/home", dir()], /not an absolute path/],
      ["a directory that does not exist", () => [join(dir(), "gone"), dir()], /does not exist/],
      ["a symlink to a directory", () => { const real = dir(); const link = `${real}-link`; symlinkSync(real, link); made.push(link); return [link, dir()]; }, /not the canonical path/],
      ["a directory open to group and others", () => [dir(0o755), dir()], /must not be accessible by group or others/],
      ["a regular file", () => { const d = dir(); const f = join(d, "f"); writeFileSync(f, "x"); return [f, dir()]; }, /not a directory/],
      ["a home inside the workspace", () => { const ws = dir(); const h = join(ws, "home"); mkdirSync(h, { mode: 0o700 }); return [h, ws]; }, /must not contain one another/],
      ["a workspace inside the home", () => { const h = dir(); const ws = join(h, "ws"); mkdirSync(ws); return [h, ws]; }, /must not contain one another/],
    ])("refuses %s", (_name, make, message) => {
      const [home, ws] = make() as [string, string];
      expect(persistentDshHomeProblem(home, ws)).toMatch(message);
      expect(() => prepareDshLaunch(DSH_PROFILES.review, { ...PARAMS, workspace: ws }, { dshHome: home })).toThrow(message);
    });
    it("without it the home is private, empty and removed on cleanup", () => {
      const launch = prepareDshLaunch(DSH_PROFILES.review, PARAMS);
      expect(existsSync(launch.env["DSH_HOME"]!)).toBe(true);
      launch.cleanup();
      expect(existsSync(launch.env["DSH_HOME"]!)).toBe(false);
    });
  });

  const cleanups: Array<() => void> = [];
  afterEach(() => { for (const c of cleanups.splice(0)) c(); });

  it("freshly copies the shipped acp template under a non-shipped name, with the overlay last and a private home", () => {
    const launch = prepareDshLaunch(DSH_PROFILES.implement, PARAMS);
    cleanups.push(launch.cleanup);
    expect(launch.args).toEqual(["--profile", "aegis-implement", "--from-default-profile", "acp", "--patch", launch.overlayPath]);
    expect(launch.dumpArgs).toEqual([...launch.args, "--dump-config"]);
    expect(launch.args[launch.args.length - 2]).toBe("--patch");
    expect(launch.env["DSH_HOME"]).toBeDefined();
    expect(existsSync(launch.env["DSH_HOME"]!)).toBe(true);
    expect(readFileSync(launch.overlayPath, "utf8")).toBe(renderDshOverlay(DSH_PROFILES.implement, PARAMS));
    // The target name is not a shipped profile name, which --from-default-profile refuses.
    for (const shipped of ["web", "headless", "sdk", "sdk-minimal", "acp"]) expect(launch.args[1]!.toLowerCase()).not.toBe(shipped);
    expect(Object.keys(launch.env)).toEqual(["DSH_HOME"]);
  });
  it("names text_consult with a hyphen and removes everything it wrote on cleanup", () => {
    const launch = prepareDshLaunch(DSH_PROFILES.text_consult, PARAMS);
    expect(launch.args[1]).toBe("aegis-text-consult");
    launch.cleanup();
    expect(existsSync(launch.overlayPath)).toBe(false);
    expect(existsSync(launch.env["DSH_HOME"]!)).toBe(false);
  });
});

describe("preflight (a fixture prints the composition; real dsh is never run)", () => {
  let fixture: NativeCodexFixture | undefined;
  afterEach(() => { fixture?.cleanup(); fixture = undefined; });
  const launch = { dumpArgs: ["--dump-config"], env: { DSH_HOME: "/nonexistent-aegis-home" } };
  const identity = () => { fixture = createNativeCodexFixture(); return { fixture, identity: resolveLocalExecutorIdentity({ command: fixture.executable }) }; };

  it("passes a composition that matches, labelled static only", async () => {
    const { fixture: f, identity: id } = identity();
    f.respondRaw(composed("review"));
    const result = await dshPreflight(id, launch, DSH_PROFILES.review, PARAMS, 20000, process.cwd());
    expect(result).toMatchObject({ ok: true, qualification: "static_configuration_only" });
    expect(f.argv(0)).toEqual(["--dump-config"]);
  });
  it("fails a composition that does not match, naming why", async () => {
    const { fixture: f, identity: id } = identity();
    f.respondRaw(dump(baseRows()));
    const result = await dshPreflight(id, launch, DSH_PROFILES.review, PARAMS, 20000, process.cwd());
    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toMatch(/tool-bash/);
  });
  it.each([
    ["a non-zero exit", (f: NativeCodexFixture) => { f.respondRaw(composed("review")); f.exitWith(2); }, /exited with code 2/],
    ["unreadable output", (f: NativeCodexFixture) => f.respondRaw("this is not a dump\n"), /could not be read/],
    ["no output", (f: NativeCodexFixture) => f.respondRaw(""), /could not be read/],
  ])("%s is a failed preflight, never a pass", async (_name, script, message) => {
    const { fixture: f, identity: id } = identity();
    script(f);
    const result = await dshPreflight(id, launch, DSH_PROFILES.review, PARAMS, 20000, process.cwd());
    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toMatch(message);
  });
  it("times out a dump that never finishes", async () => {
    const { fixture: f, identity: id } = identity();
    f.respondRaw(composed("review"));
    f.sleepFor(5);
    const result = await dshPreflight(id, launch, DSH_PROFILES.review, PARAMS, 400, process.cwd());
    expect(result).toMatchObject({ ok: false, unavailable: expect.stringMatching(/timed out/) });
  });
  it("does not run an executable whose bytes changed after approval", async () => {
    const { fixture: f, identity: id } = identity();
    appendFileSync(f.executable, "tamper");
    const result = await dshPreflight(id, launch, DSH_PROFILES.review, PARAMS, 5000, process.cwd());
    expect(result).toMatchObject({ ok: false, unavailable: expect.stringMatching(/failed revalidation/) });
    expect(f.callCount()).toBe(0);
  });
});

describe("the interpreter's entry script (node plus one hash-pinned script)", () => {
  const packages: FakeDshPackage[] = [];
  afterEach(() => { for (const p of packages.splice(0)) p.cleanup(); });
  // Prints the review composition and records exactly how it was started.
  const script = (dumpText: string): string =>
    `require("fs").writeFileSync(__dirname + "/started.json", JSON.stringify({ argv: process.argv.slice(1), execArgv: process.execArgv }));\n` +
    `process.stdout.write(${JSON.stringify(dumpText)});\n`;
  const pkg = (dumpText = composed("review"), over: { name?: string; version?: string } = {}): FakeDshPackage => {
    const p = createFakeDshPackage(script(dumpText), over);
    packages.push(p);
    return p;
  };
  const NODE = process.execPath;
  const launch = { dumpArgs: ["--profile", "aegis-review", "--dump-config"], env: { DSH_HOME: "/nonexistent-aegis-home" } };

  it("accepts the pinned package's lib/bin.js with the exact bytes", () => {
    expect(verifyDshEntry(pkg().entry)).toEqual({ ok: true });
  });
  it.each([
    ["bytes changed after the digest was taken", (p: FakeDshPackage) => { appendFileSync(p.entry.path, "//x"); return p.entry; }, /does not match the approved SHA-256/],
    ["a digest that was never this file's", (p: FakeDshPackage) => ({ ...p.entry, sha256: "0".repeat(64) }), /does not match the approved SHA-256/],
    ["a relative path", (p: FakeDshPackage) => ({ ...p.entry, path: "lib/bin.js" }), /not an absolute path/],
    ["a path that does not exist", (p: FakeDshPackage) => ({ ...p.entry, path: join(p.root, "lib", "gone.js") }), /cannot be resolved/],
    ["a path with a .. segment", (p: FakeDshPackage) => ({ ...p.entry, path: `${p.root}/lib/../lib/bin.js` }), /not the canonical path/],
    ["a symlinked directory", (p: FakeDshPackage) => {
      const link = `${p.root}-link`;
      symlinkSync(p.root, link);
      packages.push({ ...p, cleanup: () => unlinkSync(link) });
      return { ...p.entry, path: join(link, "lib", "bin.js") };
    }, /not the canonical path/],
    ["a different script in the same package", (p: FakeDshPackage) => { const other = join(p.root, "lib", "other.js"); writeFileSync(other, "1"); return { path: other, sha256: createHash("sha256").update("1").digest("hex") }; }, /not the package's lib\/bin.js/],
    ["a directory", (p: FakeDshPackage) => ({ ...p.entry, path: join(p.root, "lib") }), /not the package's lib\/bin.js/],
  ])("refuses %s", (_name, make, message) => {
    const p = pkg();
    const result = verifyDshEntry(make(p));
    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toMatch(message);
  });
  it("refuses a script that is not the pinned dsh package, however its bytes hash", () => {
    expect((verifyDshEntry(pkg(composed("review"), { version: "0.2.1-rc.4" }).entry) as { reason: string }).reason).toMatch(/0\.2\.1-rc\.4, not @deepseek-ai\/dsh@0\.2\.1-rc\.3/);
    expect((verifyDshEntry(pkg(composed("review"), { name: "left-pad" }).entry) as { reason: string }).reason).toMatch(/left-pad@0\.2\.1-rc\.3/);
    const p = pkg();
    writeFileSync(join(p.root, "package.json"), "not json");
    expect((verifyDshEntry(p.entry) as { reason: string }).reason).toMatch(/no readable package\.json/);
  });

  it("runs the real node on the pinned script with exactly the entry then the Aegis argv — no interpreter flags", async () => {
    const p = pkg();
    const result = await dshPreflight(resolveLocalExecutorIdentity({ command: NODE }), launch, DSH_PROFILES.review, PARAMS, 30000, process.cwd(), p.entry);
    expect(result).toMatchObject({ ok: true, qualification: "static_configuration_only" });
    expect(JSON.parse(readFileSync(join(p.root, "lib", "started.json"), "utf8"))).toEqual({ argv: [p.entry.path, ...launch.dumpArgs], execArgv: [] });
  });
  it("does not run a script whose bytes changed after approval, and says so", async () => {
    const p = pkg();
    appendFileSync(p.entry.path, "\n// tampered after approval\n");
    const result = await dshPreflight(resolveLocalExecutorIdentity({ command: NODE }), launch, DSH_PROFILES.review, PARAMS, 30000, process.cwd(), p.entry);
    expect(result).toMatchObject({ ok: false, unavailable: expect.stringMatching(/does not match the approved SHA-256/) });
    expect(existsSync(join(p.root, "lib", "started.json"))).toBe(false);
  });
  it("approving node does not approve another script: a good composition from the wrong script is not run", async () => {
    const approved = pkg();
    const other = pkg(composed("review"), { name: "something-else" });
    const result = await dshPreflight(resolveLocalExecutorIdentity({ command: NODE }), launch, DSH_PROFILES.review, PARAMS, 30000, process.cwd(), other.entry);
    expect(result.ok).toBe(false);
    expect(existsSync(join(other.root, "lib", "started.json"))).toBe(false);
    expect(existsSync(join(approved.root, "lib", "started.json"))).toBe(false);
  });
  it("still checks the composition the script prints", async () => {
    const p = pkg(dump(baseRows()));
    const result = await dshPreflight(resolveLocalExecutorIdentity({ command: NODE }), launch, DSH_PROFILES.review, PARAMS, 30000, process.cwd(), p.entry);
    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toMatch(/tool-bash/);
  });
});
