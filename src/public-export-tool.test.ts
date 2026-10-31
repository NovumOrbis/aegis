/**
 * PA-10 exporter (release/export-public.mjs): a deterministic, commit-based, fail-closed public-source export.
 * This test is part of the private development repository (it is excluded from the public export, which does not
 * contain the exporter).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, chmodSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error plain ESM script without types
import { exportPublic, scanFile, validateManifest, verifyExport } from "../release/export-public.mjs";

const MANIFEST = {
  schema: "aegis.public-export-manifest@v1", release: "v0.0.0-test", packageVersion: "0.0.0-test", classification: "test",
  exclude: [
    { pattern: "release/**", reason: "private release mechanics" },
    { pattern: "internal/**", reason: "internal material" },
    { pattern: "SECRET_NOTES.md", reason: "private notes" },
  ],
  requiredPublicDocuments: ["README.md"],
  exportScan: {
    forbiddenPathPatterns: [{ id: "env-file", regex: "(^|/)\\.env(\\.|$)" }],
    forbiddenContentPatterns: [
      { id: "local-absolute-path", regex: "/Users/(?!(me|example)\\b)[A-Za-z0-9._-]+" },
      { id: "credential-token", regex: "sk-ant-[A-Za-z0-9_-]{16,}" },
    ],
    allowedContent: [{ rule: "credential-token", path: "test/redaction.test.ts", literal: "sk-ant-FAKEFAKEFAKEFAKE1", reason: "synthetic redaction fixture" }],
  },
};

describe("PA-10 public export tool", () => {
  let dir: string; let repo: string; let out: string;
  const git = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" }).trim();
  const put = (path: string, text: string, mode?: number) => { const f = join(repo, path); mkdirSync(join(f, ".."), { recursive: true }); writeFileSync(f, text); if (mode) chmodSync(f, mode); };
  const commit = (msg = "c") => { git("add", "-A"); git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", msg); return git("rev-parse", "HEAD"); };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-export-"));
    repo = join(dir, "repo"); out = join(dir, "out");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q", repo]);
    put("release/public-export.json", JSON.stringify(MANIFEST));
    put("README.md", "# hello\n");
    put("src/a.ts", "export const a = 1;\n");
    put("bin/run.js", "#!/usr/bin/env node\n", 0o755);
    put("internal/plan.md", "private\n");
    put("SECRET_NOTES.md", "private\n");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("exports exactly the non-excluded tracked files of the given commit, with a verifiable manifest and modes", () => {
    const sha = commit();
    const r = exportPublic({ repo, commit: sha, out });
    expect(r.sourceCommit).toBe(sha);
    const doc = JSON.parse(readFileSync(join(out, "EXPORT_MANIFEST.json"), "utf8"));
    expect(doc.files.map((f: { path: string }) => f.path)).toEqual(["README.md", "bin/run.js", "src/a.ts"]);
    expect(existsSync(join(out, "internal"))).toBe(false);
    expect(existsSync(join(out, "SECRET_NOTES.md"))).toBe(false);
    expect((statSync(join(out, "bin/run.js")).mode & 0o111) !== 0).toBe(true);
    expect(verifyExport(out).ok).toBe(true);
  });

  it("reads the commit, not the working tree: uncommitted edits and untracked files never appear", () => {
    const sha = commit();
    put("src/a.ts", "export const a = 2; // uncommitted\n");
    put("src/untracked.ts", "x\n");
    exportPublic({ repo, commit: sha, out });
    expect(readFileSync(join(out, "src/a.ts"), "utf8")).toBe("export const a = 1;\n");
    expect(existsSync(join(out, "src/untracked.ts"))).toBe(false);
  });

  it("is deterministic and leaves the source checkout, its refs and its status untouched", () => {
    const sha = commit();
    const before = { head: git("rev-parse", "HEAD"), refs: git("for-each-ref"), status: git("status", "--porcelain=v1") };
    const a = exportPublic({ repo, commit: sha, out });
    const b = exportPublic({ repo, commit: sha, out: join(dir, "out2") });
    expect(a.contentSha256).toBe(b.contentSha256);
    expect({ head: git("rev-parse", "HEAD"), refs: git("for-each-ref"), status: git("status", "--porcelain=v1") }).toEqual(before);
  });

  it("fails closed on prohibited content and leaves neither output nor staging directory", () => {
    put("src/leak.ts", 'const p = "/Users/alice/work";\n');
    put("src/key.ts", 'const k = "sk-ant-REALLOOKINGKEY1234567890";\n');
    const sha = commit();
    expect(() => exportPublic({ repo, commit: sha, out })).toThrow(/prohibited material found/);
    expect(() => exportPublic({ repo, commit: sha, out })).toThrow(/src\/leak\.ts: local-absolute-path/);
    expect(() => exportPublic({ repo, commit: sha, out })).toThrow(/src\/key\.ts: credential-token/);
    expect(existsSync(out)).toBe(false);
    expect(readdirSync(dir).filter((n) => n.startsWith("out"))).toEqual([]);
  });

  it("accepts a scan hit only when the manifest names that exact rule, path and literal", () => {
    put("test/redaction.test.ts", 'redact("sk-ant-FAKEFAKEFAKEFAKE1");\n');
    expect(() => exportPublic({ repo, commit: commit(), out })).not.toThrow();
    put("other/redaction.test.ts", 'redact("sk-ant-FAKEFAKEFAKEFAKE1");\n');
    expect(() => exportPublic({ repo, commit: commit(), out: join(dir, "o2") })).toThrow(/credential-token/);
  });

  it("refuses a forbidden path (an env file) even though its content is clean", () => {
    put(".env.local", "A=1\n");
    expect(() => exportPublic({ repo, commit: commit(), out })).toThrow(/forbidden path \(env-file\)/);
  });

  it("refuses a symlink in the tree", () => {
    symlinkSync("/etc/hosts", join(repo, "link.txt"));
    expect(() => exportPublic({ repo, commit: commit(), out })).toThrow(/symlink in tree: link\.txt/);
    expect(existsSync(out)).toBe(false);
  });

  it("refuses an output path that exists or lies inside the source checkout", () => {
    const sha = commit();
    mkdirSync(out);
    expect(() => exportPublic({ repo, commit: sha, out })).toThrow(/already exists/);
    expect(() => exportPublic({ repo, commit: sha, out: join(repo, "export") })).toThrow(/outside the source checkout/);
    expect(() => exportPublic({ repo, commit: sha, out: join(dir, "no-such-parent", "x") })).toThrow(/parent directory of the output does not exist/);
  });

  it("refuses a stale exclude pattern and a missing required document", () => {
    put("release/public-export.json", JSON.stringify({ ...MANIFEST, exclude: [...MANIFEST.exclude, { pattern: "gone/**", reason: "stale entry" }] }));
    expect(() => exportPublic({ repo, commit: commit(), out })).toThrow(/stale exclude pattern.*gone\/\*\*/);
    put("release/public-export.json", JSON.stringify({ ...MANIFEST, requiredPublicDocuments: ["MISSING.md"] }));
    expect(() => exportPublic({ repo, commit: commit(), out: join(dir, "o3") })).toThrow(/required public document missing/);
  });

  it("validates manifest syntax: no traversal, absolute, wildcard or reasonless patterns", () => {
    const bad = (pattern: string, reason = "because reasons") => ({ ...MANIFEST, exclude: [{ pattern, reason }] });
    for (const p of ["../x", "/abs", "a/*/b", "a\\b", "", "a//b", "**"]) expect(() => validateManifest(bad(p)), p).toThrow(/pattern/);
    expect(() => validateManifest(bad("ok/**", "no"))).toThrow(/pattern and a reason/);
    expect(() => validateManifest({ ...MANIFEST, exportScan: undefined })).toThrow(/exportScan/);
    expect(() => validateManifest({ ...MANIFEST, exportScan: { ...MANIFEST.exportScan, allowedContent: [{ rule: "nope", path: "x", reason: "unknown rule" }] } })).toThrow(/allowedContent/);
  });

  it("verify detects tampering, extra files and symlinks in an export", () => {
    exportPublic({ repo, commit: commit(), out });
    writeFileSync(join(out, "src/a.ts"), "tampered\n");
    writeFileSync(join(out, "extra.txt"), "x\n");
    symlinkSync("/etc/hosts", join(out, "ln"));
    const r = verifyExport(out);
    expect(r.ok).toBe(false);
    expect(r.problems.join("\n")).toMatch(/hash\/size mismatch: src\/a\.ts[\s\S]*unlisted file: extra\.txt|unlisted file: extra\.txt[\s\S]*hash\/size mismatch/);
    expect(r.problems.join("\n")).toMatch(/symlink: ln/);
  });

  describe("the shipped manifest's scan rules (release/public-export.json)", () => {
    const real = validateManifest(JSON.parse(readFileSync(join(process.cwd(), "release", "public-export.json"), "utf8")));
    const scan = (path: string, text: string): string[] => scanFile(real, path, Buffer.from(text, "utf8"));
    const PEM_BODY = "A".repeat(32) + "b".repeat(32) + "C".repeat(64) + "+/".repeat(16);

    it("refuses an OpenAI project key (sk-proj-…) and accepts a short non-key lookalike", () => {
      expect(scan("src/x.ts", 'const k = "sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcd";')).toEqual([expect.stringContaining("credential-token")]);
      expect(scan("src/x.ts", "see sk-proj-notes for the project name")).toEqual([]);
      expect(scan("src/x.ts", "sk-proj-")).toEqual([]);
    });

    it("refuses a complete private key anywhere, including inside the allow-listed redaction test", () => {
      for (const path of ["src/other.ts", "src/memory-agent.test.ts"]) {
        const real1 = `const pem = "-----BEGIN RSA PRIVATE KEY-----\n${PEM_BODY}\n-----END RSA PRIVATE KEY-----";`;
        const real2 = `-----BEGIN PRIVATE KEY-----\n${PEM_BODY}\n-----END PRIVATE KEY-----`;
        const hit = scan(path, real1);
        expect(hit.join("\n"), path).toContain("private-key-body");
        expect(scan(path, real2).join("\n"), path).toContain("private-key-body");
        // the escaped form that appears inside source strings (backslash + n), as in the redaction test itself
        expect(scan(path, `const pem = "-----BEGIN RSA PRIVATE KEY-----\\n${PEM_BODY}\\n-----END RSA PRIVATE KEY-----";`).join("\n"), path).toContain("private-key-body");
        // real multi-line form too
        expect(scan(path, `-----BEGIN OPENSSH PRIVATE KEY-----\n${PEM_BODY}\n-----END OPENSSH PRIVATE KEY-----`).join("\n"), path).toContain("private-key-body");
      }
    });

    it("still accepts the redaction test's truncated fake PEM only in that file", () => {
      const fake = 'const pem = "-----BEGIN RSA PRIVATE KEY-----\\nMIIBOgIBAAJBAK...\\n-----END RSA PRIVATE KEY-----";';
      expect(scan("src/memory-agent.test.ts", fake)).toEqual([]);
      expect(scan("src/other.ts", fake).join("\n")).toContain("credential-token"); // header allowance is path-scoped
    });

    it("the real redaction test file in this checkout passes the real rules", () => {
      expect(scan("src/memory-agent.test.ts", readFileSync(join(process.cwd(), "src", "memory-agent.test.ts"), "utf8"))).toEqual([]);
    });
  });
});
