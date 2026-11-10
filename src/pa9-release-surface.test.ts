/**
 * PA-9 (PA9-B) release surface: CLI help grouping, version identity, and the
 * truth of the public documents (classification, unsupported features,
 * prohibited claims, security boundary, status, limitations, architecture).
 * Reads only files that ship in the public export.
 */
import { describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import { readFileSync } from "fs";
import { join } from "path";
import ts from "typescript";
import { formatDoctorReport } from "./doctor.js";

const ROOT = process.cwd();
const BIN = join(ROOT, "bin", "aegis.js");
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");
const help = execFileSync(process.execPath, [BIN, "--help"], { encoding: "utf8" });
const PUBLIC_DOCS = ["README.md", "SECURITY.md", "ARCHITECTURE.md", "HISTORY.md", "KNOWN_LIMITATIONS.md", "BUILD.md", "CONTRIBUTING.md", "THIRD_PARTY_NOTICES.md"];

/** Q-03: "not a release", but not "not a release candidate". */
const NOT_A_RELEASE = /not a release\b(?! candidate)/i;

/**
 * Q-03: sentences that present a review, audit, approval, endorsement or ownership confirmation as established.
 * A sentence is a claim when one of the patterns matches and no negation or "pending" precedes the end of the
 * match inside that same sentence. ("Independent review passed with no findings" is a claim: its negation comes
 * after the predicate. "No independent audit was completed" is not.) Table rows are scanned as one sentence.
 */
const ENDORSEMENT_PATTERNS: readonly RegExp[] = [
  // subject ... predicate: "independent review ... completed", "third-party audit was performed", "security audit passed"
  /\b(independent(ly)?|third[- ]party|external(ly)?|security)[- ]+(?:[\w-]+[- ]+){0,3}?(review|audit|assessment|verification|certification)\w*[^.\n]*?\b(approved|passed|confirmed|certified|endorsed|cleared|completed?|done|performed|conducted|successful)\b/i,
  // "has been independently reviewed / audited / verified / approved"
  /\b(has|have|had|was|were|been|is|are)\s+(?:been\s+)?(independently|externally)\s+(review|audit|verif|certif|approv|assess)\w*/i,
  // "approved / cleared / certified / endorsed for publication | release | production | public use"
  /\b(approved|cleared|certified|endorsed)\s+for\s+(publication|release|production|public)\b/i,
  // ownership confirmed, in either order
  /\bownership\b[^.\n]*?\b(confirmed|established|verified|settled)\b|\b(confirmed|established|verified)\b[^.\n]{0,30}\bownership\b/i,
];
const ENDORSEMENT_NEGATION = /\b(not|no|never|nor|without|none|neither|cannot|pending|unconfirmed)\b|n't\b/i;

function endorsementClaims(text: string): string[] {
  const claims: string[] = [];
  for (const sentence of text.split(/(?<=[.!?])\s+|\n+/)) {
    for (const pattern of ENDORSEMENT_PATTERNS) {
      const match = pattern.exec(sentence);
      if (match === null) continue;
      if (!ENDORSEMENT_NEGATION.test(sentence.slice(0, match.index + match[0].length))) claims.push(sentence.trim());
      break;
    }
  }
  return claims;
}

function section(title: string): string {
  const start = help.indexOf(`${title}`);
  expect(start, title).toBeGreaterThan(-1);
  const rest = help.slice(start + title.length);
  const end = rest.search(/\n\n/);
  return end < 0 ? rest : rest.slice(0, end);
}

describe("PA9-B CLI help", () => {
  it("has four truthful groups in order", () => {
    const order = ["Supported workflow:", "Inspection (read-only):", "Planning-only", "Legacy / advanced"];
    const pos = order.map((t) => help.indexOf(t));
    expect(pos.every((p) => p >= 0)).toBe(true);
    expect([...pos].sort((a, b) => a - b)).toEqual(pos);
  });

  it("classifies commands into the right group", () => {
    const supported = section("Supported workflow:");
    for (const c of ["project init", "doctor", "run --goal", "spec-reply", "spec-confirm", "await-approval", "dashboard", "--cancel"]) expect(supported, c).toContain(c);
    const inspection = section("Inspection (read-only):");
    for (const c of ["governance-status", "--status", "spec-status", "cost-summary", "quality-score", "verify-chain", "replay"]) expect(inspection, c).toContain(c);
    const planning = section("Planning-only");
    expect(planning).toMatch(/never grants execution authority/);
    for (const c of ["decompose", "spec <goal>", "spec-advance", "policy-eval", "schedule"]) expect(planning, c).toContain(c);
    const legacy = section("Legacy / advanced");
    for (const c of ["workspace create", "memory show", "pattern-lookup", "strategy-status", "capability-record", "batch-approve", "resume"]) expect(legacy, c).toContain(c);
  });

  it("presents no closed PA-1 writer as available", () => {
    for (const c of ["audit-append", "execute-node", "finalize-cost", "serve"]) expect(help).not.toMatch(new RegExp(`^\\s*${c}\\b`, "m"));
    expect(help).not.toMatch(/schedule[^\n]*--exec|policy-eval[^\n]*--exec|verify-chain \[--repair\]/);
    expect(help).not.toMatch(/v4\.1\.0/);
  });
});

describe("PA9-B version identity", () => {
  const pkg = JSON.parse(read("package.json"));
  const lock = JSON.parse(read("package-lock.json"));
  it("package, lockfile root, engines, and CLI agree", () => {
    expect(pkg.version).toBe("4.0.0-preview.1");
    expect(pkg.engines.node).toBe(">=20");
    expect(lock.version).toBe(pkg.version);
    expect(lock.packages[""].version).toBe(pkg.version);
    expect(lock.packages[""].engines.node).toBe(">=20");
    expect(execFileSync(process.execPath, [BIN, "--version"], { encoding: "utf8" }).trim()).toBe(pkg.version);
    expect(help).toContain(`Aegis ${pkg.version} — Developer Preview / Restricted Research Preview.`);
  });

  it("the CLI has no second product version constant", () => {
    expect(read("bin/aegis.js")).not.toMatch(/4\.0\.0-preview\.1|"0\.5\.0"/);
  });

  it("works without project state or a built engine", () => {
    const out = execFileSync(process.execPath, [BIN, "--version"], { encoding: "utf8", env: { ...process.env, AEGIS_ROOT: "/nonexistent/aegis-version-check" } });
    expect(out.trim()).toBe(pkg.version);
  });
});

describe("PA9-B public documents", () => {
  it("state the exact external classification and do not present Public Alpha as it", () => {
    for (const f of ["README.md", "SECURITY.md", "KNOWN_LIMITATIONS.md"]) {
      expect(read(f), f).toMatch(/Developer Preview \/ Restricted Research\s*\n?>?\s*Preview/);
    }
    for (const f of PUBLIC_DOCS) {
      // The internal milestone name may appear only where it is labelled as such.
      for (const line of read(f).split("\n").filter((l) => /Public Alpha/.test(l))) expect(line, f).toMatch(/internal/);
    }
  });

  it("sweep: no unsupported affirmative prohibited claim", () => {
    const claim = /production[- ](ready|quality|grade)|security[- ]approved|\bhardened\b|safe for untrusted|multi-user safe|stable (API|persisted format|format)|mathematical, not trust-based|100% measured/i;
    for (const f of PUBLIC_DOCS) {
      const lines = read(f).split("\n");
      lines.forEach((line, i) => {
        if (!claim.test(line)) return;
        const window = `${lines[i - 1] ?? ""}\n${line}`;
        expect(/\b(not|no|never|nor|without)\b|\*\*No\*\*|is the gate for/i.test(window), `${f}:${i + 1}: ${line.trim()}`).toBe(true);
      });
    }
  });

  it("no document claims response-only verification everywhere or a cwd fallback", () => {
    for (const f of PUBLIC_DOCS) {
      const t = read(f);
      expect(t, f).not.toMatch(/verification is response-only \(the reviewer checks/);
      expect(t, f).not.toMatch(/workers run in (whatever directory|the current directory of)/);
    }
    const readme = read("README.md");
    expect(readme).toMatch(/declared files/);
    expect(readme).toMatch(/does not establish current\s+working-tree equality/);
    expect(readme).toMatch(/target_working_directory_required/);
    expect(readme).toMatch(/Node\.js 20/);
    expect(readme).toMatch(/not part of this preview/);
  });

  it("the unsupported-feature table matches the product contract", () => {
    const readme = read("README.md");
    const table = readme.slice(readme.indexOf("## Not available in this preview"), readme.indexOf("## Publication status"));
    for (const row of ["General multi-provider execution", "Claude Code plugin", "Runs without a registered target", "Remote execution",
      "Checkpoint resume", "Automatic retry", "MoA", "Recursive orchestration", "Whole-repository verification", "Plan/DAG editing", "Provider configuration"]) {
      expect(table, row).toContain(row);
    }
  });

  it("SECURITY.md states the boundary terms", () => {
    const s = read("SECURITY.md");
    for (const re of [/same user/i, /single operator|one operator/i, /No operating-system sandbox/i, /does not make hostile or\s+untrusted/i,
      /depends on the key staying secret/i, /not provider attestation/i, /does not prove model statements/i,
      /limited to those rules/i, /cannot be proven by Aegis/i, /not enterprise identity and access\s+management/i,
      /\*?\*?not\*?\*? a multi-user system/i, /declared, historical file\s+snapshot/i, /not cover the current repository state/i]) {
      expect(s).toMatch(re);
    }
  });

  it("status and known limitations are consistent and do not over-read slice closure", () => {
    // Q-03: this test used to pin the candidate-stage status sentences word for word ("Independent review and
    // ownership confirmation remain pending", "Nothing has been published"). Those sentences describe a moment, not
    // the software: they become false the day the status changes, and every honest status update then failed the
    // repository's own tests. What is asserted now holds under any truthful wording, before or after publication:
    //   1. the README says development has stopped, and that the CLI classification is not a publication approval;
    //   2. its "Publication status" section says the snapshot is not a release (and not merely "not a release
    //      candidate") and carries no roadmap or maintenance commitment;
    //   3. the README states its review status positively: whatever review took place, it is not a third-party
    //      security audit (the durable counterpart of the old "independent review ... pending" sentence);
    //   4. KNOWN_LIMITATIONS says the same thing about release status;
    //   5. no public document presents a review, audit, approval, endorsement or ownership confirmation as an
    //      established fact (see `endorsementClaims`).
    const status = read("README.md");
    expect(status).toMatch(/Development (paused|stopped)/);
    expect(status).toContain("not a publication approval");
    const publicationStart = status.indexOf("## Publication status");
    expect(publicationStart).toBeGreaterThan(-1);
    const publicationRest = status.slice(publicationStart + "## Publication status".length);
    const publicationEnd = publicationRest.search(/\n## /);
    const publication = publicationEnd < 0 ? publicationRest : publicationRest.slice(0, publicationEnd);
    expect(publication).toMatch(NOT_A_RELEASE);
    expect(publication).toMatch(/\bno (roadmap|maintenance commitment)/i);
    expect(status).toMatch(/not a third-party security audit/i);
    const limits = read("KNOWN_LIMITATIONS.md");
    for (const re of [/no\s+operating-system\s+sandbox/i, /Claude Code is the default executor/, /No resume and no retry/, /Cancellation is cooperative/,
      /Clean Git is recommended, not enforced/, /NOT_PROVABLE/, /plugin is not part of this preview/i, /response-only/,
      /declared, historical snapshot/, NOT_A_RELEASE]) expect(limits).toMatch(re);
    for (const f of PUBLIC_DOCS) expect(endorsementClaims(read(f)).map((claim) => `${f}: ${claim}`)).toEqual([]);
  });

  it("the endorsement scan flags affirmative review/approval claims and accepts negated ones", () => {
    const flagged = [
      "Aegis has been independently reviewed and audited.",
      "| Independent review | Confirmed |",
      "Independent review: completed.",
      "The owner confirmed ownership.",
      "Approved for publication.",
      "An independent security audit was completed in November.",
      "Independent review passed with no findings.",
      "Ownership has been confirmed by the maintainer.",
      "This snapshot was certified for production use.",
      "A third-party audit was performed and passed.",
    ];
    for (const sentence of flagged) expect(endorsementClaims(sentence), sentence).toHaveLength(1);
    const accepted = [
      "No independent security audit was completed.",
      "It has not been independently reviewed.",
      "These were maintainer-directed reviews, not a third-party security audit.",
      "Independent review and ownership confirmation remain pending.",
      "That label is not a publication approval, a release or a support commitment.",
      "It was never approved for publication.",
      "A failing review verdict never stops EXECUTION_COMPLETED.",
      "The reviewer sees the declared files as captured when the task completed.",
    ];
    for (const sentence of accepted) expect(endorsementClaims(sentence), sentence).toEqual([]);
    expect("It is not a release.").toMatch(NOT_A_RELEASE);
    expect("It is not a release candidate.").not.toMatch(NOT_A_RELEASE);
  });

  it("ARCHITECTURE describes disabled routes, POST /api/runs, and internal diagnostics truthfully", () => {
    const a = read("ARCHITECTURE.md");
    expect(a).toMatch(/POST \/api\/runs/);
    expect(a).toMatch(/answers HTTP 410/);
    for (const r of ["`/api/run`", "`/api/graphs`", "`/api/graphs/:graphId`", "`/api/plan`", "`/api/plan/validate`", "`/api/settings/providers/:providerId/probe`"]) expect(a, r).toContain(r);
    expect(a).toMatch(/internal, read-only, and \*\*not a stable public API\*\*/);
    expect(a).toMatch(/conditional on key integrity/);
    expect(a).toMatch(/target_working_directory_required/);
    expect(a).not.toMatch(/mathematical, not trust-based/);
  });
});


describe("PA-9 Corrective R1 shipped classification and disclosure", () => {
  it("sweeps executable literals separately from historical comments and internal doctor plans", () => {
    const internalDoctorLabels = new Set([
      '"Public Alpha first-run readiness"',
      '"Public Alpha readiness writer"',
    ]);
    for (const file of ["bin/aegis.js", "src/doctor.ts", "src/node-capability-authority.ts"]) {
      const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
      function visit(node: ts.Node): void {
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
          const literal = node.getText(source);
          if (literal.includes("Public Alpha")) {
            expect(file).toBe("src/doctor.ts");
            expect(internalDoctorLabels.has(literal), `${file}: ${literal}`).toBe(true);
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(source);
      expect(read(file), file).toContain("Public Pre-Alpha");
    }
    expect(JSON.parse(read("package.json")).files).not.toContain("bin/aegis-serve.js");
  });

  it("current dashboard copy is pre-alpha; its unreferenced historical template stays inert", () => {
    const dashboard = read("bin/dashboard.html");
    const template = /<template id="public-alpha-read-only-contract">[\s\S]*?<\/template>/;
    expect(dashboard.match(template)?.[0]).toContain("Read-only in Public Alpha");
    expect(dashboard.match(/public-alpha-read-only-contract/g)).toHaveLength(1);
    expect(dashboard.replace(template, "")).not.toContain("Public Alpha");
    // Executor wording: Claude Code is the default; Codex/DeepSeek are experimental, explicitly configured workers.
    for (const copy of ["Claude Code is the default executor; Codex and DeepSeek workers are experimental and run only when explicitly configured.",
      "Claude Code is the default executor; experimental Codex and DeepSeek workers run only when explicitly configured in the project policy."]) expect(dashboard).toContain(copy);
    expect(dashboard).not.toMatch(/Execution runs on the Claude Code CLI only/);
    expect(dashboard).not.toMatch(/runs execute on the Claude Code CLI/);
    for (const copy of ["Resume is not available in Public Pre-Alpha",
      "this Public Pre-Alpha build", "Task-level pause and resume are not available in this Public Pre-Alpha"]) expect(dashboard).toContain(copy);
    // No surface — CLI included — offers task-level controls, so none may be implied.
    expect(dashboard).not.toContain("CLI-only in Public Pre-Alpha");
  });

  it.each(["PASS", "WARN", "BLOCKED"] as const)("doctor %s readiness identifies the current preview", (status) => {
    const report = formatDoctorReport({ status, checks: [], localOnly: true, l2Required: false });
    expect(report).toContain("Result: Public Pre-Alpha");
    expect(report).not.toContain("Public Alpha");
  });

  it("pilot status and outcome remain explicitly unestablished pending PA-10", () => {
    const doc = read("KNOWN_LIMITATIONS.md");
    expect(doc).toContain("NOT_ESTABLISHED_FROM_REPOSITORY_EVIDENCE");
    expect(doc).toContain("NOT_RECORDED");
    expect(doc).toContain("Historical slice closure is not publication approval");
    expect(doc).not.toMatch(/pilot[^\n|]*(in progress|active|completed|successful)/i);
  });

  it("README distinguishes the local interactive workflow from remote execution and stable diagnostics", () => {
    const row = read("README.md").split("\n").find((line) => line.startsWith("| Remote execution |"))!;
    expect(row).toContain("Disabled.");
    expect(row).toContain("local loopback application/API");
    for (const operation of ["run creation", "spec interaction", "approval/governance actions", "cancellation", "status/inspection"]) expect(row).toContain(operation);
    expect(row).toContain("not a remote execution service/API");
    expect(row).toContain("diagnostic GET endpoints are not stable public APIs");
    expect(row).not.toContain("inspection and status only");
  });
});
