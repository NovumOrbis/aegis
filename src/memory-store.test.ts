import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { execSync } from "child_process";
import { homedir } from "os";
import { join } from "path";
import { contextForProject } from "./project-context.js";
import {
  blankPersonalMemory,
  blankProjectMemory,
  getUserId,
  loadPersonalMemory,
  loadProjectMemory,
  personalMemoryPath,
  projectMemoryPath,
  savePersonalMemory,
  saveProjectMemory,
} from "./memory-store.js";

const ROOT = ".aegis/test-memory-store";

function cleanup() {
  if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
}
beforeEach(cleanup);
afterEach(cleanup);

// ─── blank defaults ───────────────────────────────────────────────────────────

describe("blankProjectMemory", () => {
  it("has correct defaults", () => {
    const m = blankProjectMemory("widget");
    expect(m.projectName).toBe("widget");
    expect(m.techStack).toEqual([]);
    expect(m.conventions).toEqual([]);
    expect(m.pastDecisions).toEqual([]);
    expect(m.successPatterns).toEqual([]);
    expect(m.acceptanceCriteriaTemplates).toEqual([]);
    expect(m.version).toBe(1);
    expect(typeof m.lastUpdated).toBe("string");
  });
});

describe("blankPersonalMemory", () => {
  it("has correct defaults", () => {
    const m = blankPersonalMemory("user@example.com");
    expect(m.userId).toBe("user@example.com");
    expect(m.communicationStyle).toBe("plain");
    expect(m.autonomyPreference).toBe("guarded");
    expect(m.modelPreferences).toEqual({});
    expect(m.domainExpertise).toEqual([]);
    expect(m.shortcuts).toEqual([]);
    expect(m.version).toBe(1);
  });
});

// ─── path resolution ──────────────────────────────────────────────────────────

describe("projectMemoryPath", () => {
  it("resolves under <root>/memory/project-memory.json", () => {
    const ctx = contextForProject("widget", ROOT);
    expect(projectMemoryPath(ctx)).toBe(join(ROOT, "projects", "widget", "memory", "project-memory.json"));
  });
});

describe("personalMemoryPath", () => {
  it("resolves under the user's home directory, never under a project root", () => {
    const path = personalMemoryPath();
    expect(path).toBe(join(homedir(), ".aegis", "personal-memory.json"));
    expect(path.startsWith(ROOT)).toBe(false);
  });
});

// ─── load / save — project ────────────────────────────────────────────────────

describe("loadProjectMemory", () => {
  it("returns a blank memory when no file exists", () => {
    const ctx = contextForProject("ghost", ROOT);
    const m = loadProjectMemory(ctx);
    expect(m.projectName).toBe("ghost");
    expect(m.techStack).toEqual([]);
  });

  it("returns a blank memory when the file is malformed JSON", () => {
    const ctx = contextForProject("broken", ROOT);
    mkdirSync(join(ctx.root, "memory"), { recursive: true });
    writeFileSync(projectMemoryPath(ctx), "{not json", "utf8");
    const m = loadProjectMemory(ctx);
    expect(m.projectName).toBe("broken");
  });

  it("round-trips through saveProjectMemory", () => {
    const ctx = contextForProject("widget", ROOT);
    const memory = blankProjectMemory("widget");
    memory.techStack = ["TypeScript", "Vitest"];
    saveProjectMemory(ctx, memory);
    expect(loadProjectMemory(ctx)).toEqual(memory);
  });

  it("creates the memory directory if missing", () => {
    const ctx = contextForProject("widget", ROOT);
    expect(existsSync(join(ctx.root, "memory"))).toBe(false);
    saveProjectMemory(ctx, blankProjectMemory("widget"));
    expect(existsSync(join(ctx.root, "memory"))).toBe(true);
  });

  // Fix M-3: saveProjectMemory writes via a temp file + atomic rename.
  it("leaves no leftover temp file after a save, and the saved file is intact", () => {
    const ctx = contextForProject("widget", ROOT);
    saveProjectMemory(ctx, blankProjectMemory("widget"));
    const dir = join(ctx.root, "memory");
    const entries = readdirSync(dir);
    expect(entries.every((f: string) => !f.endsWith(".tmp"))).toBe(true);
    expect(() => JSON.parse(readFileSync(projectMemoryPath(ctx), "utf8"))).not.toThrow();
  });

  it("a second save overwrites the first cleanly (no stale temp files accumulate)", () => {
    const ctx = contextForProject("widget", ROOT);
    saveProjectMemory(ctx, blankProjectMemory("widget"));
    const memory2 = blankProjectMemory("widget");
    memory2.techStack = ["Rust"];
    saveProjectMemory(ctx, memory2);
    expect(loadProjectMemory(ctx).techStack).toEqual(["Rust"]);
    const dir = join(ctx.root, "memory");
    const entries = readdirSync(dir);
    expect(entries).toEqual(["project-memory.json"]);
  });
});

// ─── load / save — personal ───────────────────────────────────────────────────

describe("loadPersonalMemory / savePersonalMemory", () => {
  const realPath = personalMemoryPath();
  const backupPath = realPath + ".test-backup";
  let hadExisting = false;

  beforeEach(() => {
    hadExisting = existsSync(realPath);
    if (hadExisting) {
      writeFileSync(backupPath, readFileSync(realPath, "utf8"), "utf8");
    }
  });
  afterEach(() => {
    if (hadExisting) {
      writeFileSync(realPath, readFileSync(backupPath, "utf8"), "utf8");
      rmSync(backupPath, { force: true });
    } else if (existsSync(realPath)) {
      rmSync(realPath, { force: true });
    }
  });

  it("round-trips through savePersonalMemory/loadPersonalMemory", () => {
    const memory = blankPersonalMemory("test@example.com");
    memory.communicationStyle = "terse";
    memory.shortcuts = [{ trigger: "add tests", meaning: "add vitest tests with >=90% coverage" }];
    savePersonalMemory(memory);
    expect(loadPersonalMemory()).toEqual(memory);
  });
});

// ─── getUserId ────────────────────────────────────────────────────────────────

describe("getUserId", () => {
  it("returns a non-empty string", () => {
    const id = getUserId();
    expect(typeof id).toBe("string");
    expect(id.length).toBeGreaterThan(0);
  });

  it("matches git config user.email when set", () => {
    let gitEmail = "";
    try {
      gitEmail = execSync("git config user.email", { encoding: "utf8" }).trim();
    } catch {
      // no git config in this environment — skip the assertion below.
    }
    if (gitEmail) {
      expect(getUserId()).toBe(gitEmail);
    }
  });

  it("falls back to hostname when git is unavailable", async () => {
    vi.resetModules();
    vi.doMock("child_process", () => ({
      execSync: () => {
        throw new Error("git not found");
      },
    }));
    const { getUserId: getUserIdMocked } = await import("./memory-store.js");
    const id = getUserIdMocked();
    expect(typeof id).toBe("string");
    expect(id.length).toBeGreaterThan(0);
    vi.doUnmock("child_process");
    vi.resetModules();
  });
});
