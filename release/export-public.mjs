#!/usr/bin/env node
/**
 * PA-10 public export (private release mechanics; this file is itself excluded from the export).
 *
 *   node release/export-public.mjs --commit <rev> --out <new-dir> [--repo <path>]
 *   node release/export-public.mjs --verify <export-dir>
 *
 * Builds a public-source tree from ONE specified Git commit (never from the working tree), using the
 * `release/public-export.json` found IN THAT COMMIT as the scope authority. It reads the repository and
 * writes only the output directory: it never modifies the source checkout, its refs, or its history, does not
 * contact a network, and does not publish anything. The output is staged next to its final path and renamed
 * only after every check passes; any failure removes the staging directory and leaves nothing behind.
 *
 * Semantics (see release/public-export.json "patternSyntax"): a pattern ending in "/**" excludes every path
 * under that directory; any other pattern excludes exactly that path. Patterns must be plain relative paths;
 * a pattern that matches no tracked path is an error (a stale pattern would silently widen the export).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const MANIFEST_PATH = "release/public-export.json";
const OUTPUT_MANIFEST = "EXPORT_MANIFEST.json";
const MAX_SCAN_BYTES = 8 * 1024 * 1024;

class ExportError extends Error {}
const fail = (message) => { throw new ExportError(message); };
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

function git(repo, args, options = {}) {
  return execFileSync("git", ["-C", repo, ...args], { maxBuffer: 1 << 30, ...options });
}

/** Structural validation of the in-commit manifest; returns it. */
export function validateManifest(manifest) {
  if (manifest === null || typeof manifest !== "object") fail("manifest is not an object");
  if (manifest.schema !== "aegis.public-export-manifest@v1") fail(`unexpected manifest schema ${String(manifest.schema)}`);
  if (typeof manifest.release !== "string" || typeof manifest.packageVersion !== "string") fail("manifest release/packageVersion missing");
  if (!Array.isArray(manifest.exclude) || manifest.exclude.length === 0) fail("manifest.exclude must be a non-empty array");
  for (const { pattern, reason } of manifest.exclude) {
    if (typeof pattern !== "string" || typeof reason !== "string" || reason.length < 6) fail(`exclude entry needs a pattern and a reason: ${JSON.stringify(pattern)}`);
    const body = pattern.endsWith("/**") ? pattern.slice(0, -3) : pattern;
    if (body === "" || isAbsolute(pattern) || pattern.startsWith("/") || pattern.includes("\\") || pattern.includes("\0")) fail(`unsafe exclude pattern ${JSON.stringify(pattern)}`);
    if (body.split("/").some((s) => s === "" || s === "." || s === "..") || /[*?[\]{}]/.test(body)) fail(`exclude pattern must be a plain path (optionally ending in /**): ${JSON.stringify(pattern)}`);
  }
  if (!Array.isArray(manifest.requiredPublicDocuments)) fail("manifest.requiredPublicDocuments missing");
  const scan = manifest.exportScan;
  if (scan === null || typeof scan !== "object") fail("manifest.exportScan missing");
  for (const key of ["forbiddenPathPatterns", "forbiddenContentPatterns", "allowedContent"]) if (!Array.isArray(scan[key])) fail(`manifest.exportScan.${key} missing`);
  for (const rule of [...scan.forbiddenPathPatterns, ...scan.forbiddenContentPatterns]) { try { new RegExp(rule.regex, "u"); } catch { fail(`invalid regex in exportScan: ${rule.id}`); } }
  const ruleIds = new Set([...scan.forbiddenPathPatterns, ...scan.forbiddenContentPatterns].map((r) => r.id));
  for (const a of scan.allowedContent) {
    if (!ruleIds.has(a.rule) || typeof a.path !== "string" || typeof a.reason !== "string" || a.reason.length < 6) fail(`allowedContent entry needs a known rule, a path and a reason: ${JSON.stringify(a)}`);
  }
  return manifest;
}

const excludedBy = (manifest, path) => manifest.exclude.find(({ pattern }) =>
  pattern.endsWith("/**") ? path.startsWith(pattern.slice(0, -2)) : path === pattern);

/** Reject any tracked path that is not a plain, forward-slash, relative, traversal-free name. */
function checkPath(path) {
  if (path === "" || path.startsWith("/") || path.includes("\\") || path.includes("\0")) fail(`unsafe path in tree: ${JSON.stringify(path)}`);
  const segs = path.split("/");
  if (segs.some((s) => s === "" || s === "." || s === ".." || s === ".git")) fail(`unsafe path in tree: ${JSON.stringify(path)}`);
}

function listTree(repo, sha) {
  const raw = git(repo, ["ls-tree", "-r", "-z", "--full-tree", "-l", sha]);
  const entries = [];
  for (const rec of raw.toString("utf8").split("\0")) {
    if (rec === "") continue;
    const tab = rec.indexOf("\t");
    const [mode, type, object, size] = rec.slice(0, tab).split(/\s+/);
    entries.push({ mode, type, object, size: Number(size), path: rec.slice(tab + 1) });
  }
  return entries;
}

function isText(buf) { return !buf.subarray(0, 8000).includes(0); }

/** Scan one file (path + content) against the manifest's rules. Returns violations. */
export function scanFile(manifest, path, buf) {
  const scan = manifest.exportScan;
  const violations = [];
  // An allowance names one rule, one path and the exact matched text; nothing broader is accepted.
  const allowed = (ruleId, matched) => scan.allowedContent.some((a) => a.rule === ruleId && a.path === path && a.literal === matched);
  for (const rule of scan.forbiddenPathPatterns) {
    if (new RegExp(rule.regex, "u").test(path) && !scan.allowedContent.some((a) => a.rule === rule.id && a.path === path && a.literal === undefined)) violations.push(`${path}: forbidden path (${rule.id})`);
  }
  if (!isText(buf) || buf.length > MAX_SCAN_BYTES) return violations;
  const text = buf.toString("utf8");
  for (const rule of scan.forbiddenContentPatterns) {
    for (const m of text.matchAll(new RegExp(rule.regex, "gu"))) {
      if (allowed(rule.id, m[0])) continue;
      violations.push(`${path}: ${rule.id}: ${JSON.stringify(m[0].slice(0, 60))}`);
    }
  }
  return violations;
}

function aggregate(files) {
  const h = createHash("sha256");
  for (const f of files) h.update(`${f.path}\0${f.mode}\0${f.sha256}\n`);
  return h.digest("hex");
}

export function exportPublic({ repo, commit, out }) {
  const repoRoot = realpathSync(resolve(git(resolve(repo), ["rev-parse", "--show-toplevel"]).toString().trim()));
  const sha = git(repoRoot, ["rev-parse", "--verify", `${commit}^{commit}`]).toString().trim();
  const treeSha = git(repoRoot, ["rev-parse", `${sha}^{tree}`]).toString().trim();

  // The output must be a new path outside the source checkout and its git directory.
  const outAbs = resolve(out);
  if (existsSync(outAbs)) fail(`output path already exists: ${outAbs}`);
  if (!existsSync(dirname(outAbs))) fail(`parent directory of the output does not exist: ${dirname(outAbs)}`);
  const parent = realpathSync(dirname(outAbs));
  const outReal = join(parent, outAbs.slice(dirname(outAbs).length + 1));
  const gitDir = realpathSync(resolve(repoRoot, git(repoRoot, ["rev-parse", "--git-common-dir"]).toString().trim()));
  const inside = (a, b) => a === b || a.startsWith(b + sep);
  if (inside(outReal, repoRoot) || inside(repoRoot, outReal) || inside(outReal, gitDir)) fail("output must be outside the source checkout and its git directory");

  const manifest = validateManifest(JSON.parse(git(repoRoot, ["show", `${sha}:${MANIFEST_PATH}`]).toString("utf8")));
  const entries = listTree(repoRoot, sha);
  for (const e of entries) {
    checkPath(e.path);
    if (e.type !== "blob") fail(`unexpected non-file entry (${e.type}) at ${e.path}`);
    if (e.mode === "120000") fail(`symlink in tree: ${e.path}`);
    if (e.mode !== "100644" && e.mode !== "100755") fail(`unexpected file mode ${e.mode} at ${e.path}`);
  }
  const lower = new Map();
  for (const e of entries) { const k = e.path.toLowerCase(); if (lower.has(k) && lower.get(k) !== e.path) fail(`case-colliding paths: ${e.path} / ${lower.get(k)}`); lower.set(k, e.path); }

  const used = new Set();
  const kept = [];
  const excluded = [];
  for (const e of entries) {
    const hit = excludedBy(manifest, e.path);
    if (hit) { used.add(hit.pattern); excluded.push(e.path); } else kept.push(e);
  }
  for (const { pattern } of manifest.exclude) if (!used.has(pattern)) fail(`stale exclude pattern matches no tracked path: ${pattern}`);
  for (const doc of manifest.requiredPublicDocuments) if (!kept.some((e) => e.path === doc)) fail(`required public document missing from the export: ${doc}`);
  if (kept.some((e) => e.path === OUTPUT_MANIFEST)) fail(`${OUTPUT_MANIFEST} is reserved`);

  const staging = `${outReal}.staging-${process.pid}`;
  const cleanup = () => { try { rmSync(staging, { recursive: true, force: true }); } catch { /* best effort */ } };
  try {
    mkdirSync(staging, { recursive: false });
    const files = [];
    const violations = [];
    for (const e of kept.sort((a, b) => (a.path < b.path ? -1 : 1))) {
      const buf = git(repoRoot, ["cat-file", "blob", e.object]);
      violations.push(...scanFile(manifest, e.path, buf));
      const dest = join(staging, ...e.path.split("/"));
      if (relative(staging, dest).startsWith("..")) fail(`path escapes the export: ${e.path}`);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, buf, { flag: "wx" });
      chmodSync(dest, e.mode === "100755" ? 0o755 : 0o644);
      files.push({ path: e.path, mode: e.mode === "100755" ? "755" : "644", size: buf.length, sha256: sha256(buf) });
    }
    if (violations.length > 0) fail(`prohibited material found, nothing exported:\n  ${violations.join("\n  ")}`);

    const doc = {
      schema: "aegis.public-export-output@v1",
      release: manifest.release, packageVersion: manifest.packageVersion, classification: manifest.classification,
      sourceCommit: sha, sourceTree: treeSha, manifestPath: MANIFEST_PATH, manifestSha256: sha256(git(repoRoot, ["show", `${sha}:${MANIFEST_PATH}`])),
      fileCount: files.length, totalBytes: files.reduce((n, f) => n + f.size, 0), excludedCount: excluded.length, contentSha256: aggregate(files),
      excludePatterns: manifest.exclude.map((x) => x.pattern),
      files,
    };
    writeFileSync(join(staging, OUTPUT_MANIFEST), JSON.stringify(doc, null, 2) + "\n", { flag: "wx" });
    const check = verifyExport(staging, { quiet: true });
    if (!check.ok) fail(`self-verification failed: ${check.problems.join("; ")}`);
    renameSync(staging, outReal);
    return { out: outReal, ...doc, files: undefined, filesListed: files.length };
  } catch (error) {
    cleanup();
    throw error;
  }
}

/** Verify an export directory against its own manifest: exact file set, hashes, modes, no symlinks. */
export function verifyExport(dir, { quiet = false } = {}) {
  const root = realpathSync(resolve(dir));
  const problems = [];
  const doc = JSON.parse(readFileSync(join(root, OUTPUT_MANIFEST), "utf8"));
  const listed = new Map(doc.files.map((f) => [f.path, f]));
  const seen = new Set();
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const abs = join(d, name);
      const st = lstatSync(abs);
      const rel = relative(root, abs).split(sep).join("/");
      if (st.isSymbolicLink()) { problems.push(`symlink: ${rel}`); continue; }
      if (st.isDirectory()) { walk(abs); continue; }
      if (rel === OUTPUT_MANIFEST) continue;
      seen.add(rel);
      const f = listed.get(rel);
      if (f === undefined) { problems.push(`unlisted file: ${rel}`); continue; }
      const buf = readFileSync(abs);
      if (sha256(buf) !== f.sha256 || buf.length !== f.size) problems.push(`hash/size mismatch: ${rel}`);
      if (((statSync(abs).mode & 0o111) !== 0) !== (f.mode === "755")) problems.push(`mode mismatch: ${rel}`);
    }
  };
  walk(root);
  for (const p of listed.keys()) if (!seen.has(p)) problems.push(`missing file: ${p}`);
  if (aggregate(doc.files) !== doc.contentSha256) problems.push("contentSha256 does not match the file list");
  if (!quiet && problems.length === 0) return { ok: true, problems, fileCount: doc.files.length, contentSha256: doc.contentSha256, sourceCommit: doc.sourceCommit };
  return { ok: problems.length === 0, problems, fileCount: doc.files.length, contentSha256: doc.contentSha256, sourceCommit: doc.sourceCommit };
}

function main(argv) {
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--commit" || a === "--out" || a === "--repo" || a === "--verify") opt[a.slice(2)] = argv[++i];
    else fail(`unknown argument ${a}`);
  }
  if (opt.verify !== undefined) {
    const r = verifyExport(opt.verify);
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.ok ? 0 : 1);
  }
  if (opt.commit === undefined || opt.out === undefined) fail("usage: export-public.mjs --commit <rev> --out <new-dir> [--repo <path>] | --verify <dir>");
  const r = exportPublic({ repo: opt.repo ?? process.cwd(), commit: opt.commit, out: opt.out });
  console.log(JSON.stringify(r, null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try { main(process.argv.slice(2)); } catch (e) {
    console.error(e instanceof ExportError ? `export refused: ${e.message}` : e);
    process.exit(e instanceof ExportError ? 2 : 1);
  }
}
