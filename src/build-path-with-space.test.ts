/**
 * The build launcher must work from a checkout whose path contains a space.
 * It used to pass `new URL(...).pathname` to the compiler, which keeps the
 * space percent-encoded and so names a file that does not exist.
 */
import { describe, it, expect, afterEach } from "vitest";
import { spawnSync } from "child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const ROOT = process.cwd();
let dir: string | undefined;

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe("scripts/build.mjs", () => {
  it("compiles from a checkout path that contains a space", () => {
    dir = mkdtempSync(join(tmpdir(), "aegis-build-"));
    const checkout = join(dir, "check out");
    mkdirSync(join(checkout, "scripts"), { recursive: true });
    mkdirSync(join(checkout, "src"));
    copyFileSync(join(ROOT, "scripts", "build.mjs"), join(checkout, "scripts", "build.mjs"));
    symlinkSync(join(ROOT, "node_modules"), join(checkout, "node_modules"));
    writeFileSync(join(checkout, "src", "a.ts"), "export const a: number = 1;\n");
    writeFileSync(
      join(checkout, "tsconfig.build.json"),
      JSON.stringify({ compilerOptions: { outDir: "dist", rootDir: "src", module: "ES2022", target: "ES2022", types: [] }, include: ["src"] })
    );
    const result = spawnSync(process.execPath, [join(checkout, "scripts", "build.mjs")], { cwd: checkout, encoding: "utf8" });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(existsSync(join(checkout, "dist", "a.js"))).toBe(true);
  }, 60_000);
});
