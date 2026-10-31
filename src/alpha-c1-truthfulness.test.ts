/**
 * ALPHA-C1 — Public Alpha truthfulness contract.
 *
 * These are static/textual contract assertions. They exist so a future change
 * cannot silently re-introduce a claim that the Public Alpha product does not
 * honor, and cannot re-surface a dashboard control that has no supported
 * backing.
 *
 * The Public Alpha contract asserted here is:
 *   CLI-first · local-first · single-operator · Claude Code CLI runtime only.
 *
 * Each `it` is labelled with its acceptance id (C1-01 … C1-10).
 */
import { describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import { readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { fileURLToPath } from "url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

const DASHBOARD = read("bin/dashboard.html");
const README = read("README.md");
const CHANGELOG = read("CHANGELOG.md");
const ARCHITECTURE = read("docs/ARCHITECTURE.md");
const ROADMAP = read("docs/ROADMAP.md");
const DEMO = read("docs/demo.md");

function collectSkillDocs(dir: string, prefix = "skills"): ReadonlyArray<readonly [string, string]> {
  return readdirSync(dir).sort().flatMap((entry) => {
    const absolute = join(dir, entry);
    const relative = join(prefix, entry);
    if (statSync(absolute).isDirectory()) return collectSkillDocs(absolute, relative);
    return entry === "SKILL.md" ? [[relative, read(relative)] as const] : [];
  });
}

const CURRENT_SKILLS = collectSkillDocs(join(ROOT, "skills"));

/** Every currently-published doc surface C1 owns. */
const CURRENT_DOCS: ReadonlyArray<readonly [string, string]> = [
  ["README.md", README],
  ["CHANGELOG.md", CHANGELOG],
  ["docs/ARCHITECTURE.md", ARCHITECTURE],
  ["docs/ROADMAP.md", ROADMAP],
  ["docs/demo.md", DEMO],
  ...CURRENT_SKILLS,
];

describe("C3-10 truthfulness sweep coverage includes shipped skills", () => {
  it("discovers every shipped skills/**/SKILL.md surface", () => {
    expect(CURRENT_SKILLS.length).toBeGreaterThan(0);
    expect(CURRENT_SKILLS.map(([name]) => name)).toContain("skills/orchestrate/SKILL.md");
  });
});

/** The dashboard's inline `<script>` bodies, concatenated. */
const DASHBOARD_JS = [...DASHBOARD.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map((m) => m[1] ?? "")
  .join("\n");

/** Extract balanced JavaScript call expressions for a narrow source guard. */
function extractCalls(source: string, callee: string): string[] {
  const marker = `${callee}(`;
  const calls: string[] = [];
  let cursor = 0;
  while (true) {
    const start = source.indexOf(marker, cursor);
    if (start < 0) break;
    let depth = 0;
    let quote: "'" | '"' | "`" | null = null;
    let escaped = false;
    let end = -1;
    for (let i = start + callee.length; i < source.length; i += 1) {
      const char = source[i] ?? "";
      if (quote !== null) {
        if (escaped) {
          escaped = false;
        } else if (char === "\\") {
          escaped = true;
        } else if (char === quote) {
          quote = null;
        }
        continue;
      }
      if (char === "'" || char === '"' || char === "`") {
        quote = char;
      } else if (char === "(") {
        depth += 1;
      } else if (char === ")") {
        depth -= 1;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    if (end < 0) break;
    calls.push(source.slice(start, end));
    cursor = end;
  }
  return calls;
}

/** Markup only — the part of the page a user can see and click. */
/**
 * The region of a doc that speaks about the CURRENT product.
 *
 * ROADMAP.md's "Planned — Phase 3" section is explicitly future work and is
 * banner-marked as unavailable, so claims there are checked by
 * `roadmap marks its planned section as unavailable` instead of line-by-line.
 */
function productRegion(name: string, text: string): string {
  if (name !== "docs/ROADMAP.md") return text;
  const cut = text.indexOf("## Planned — Phase 3");
  return cut < 0 ? text : text.slice(0, cut);
}

/** Lines i-3 … i+3 — a qualifier is accepted anywhere in the wrapped claim. */
function claimWindow(lines: readonly string[], i: number): string {
  return lines.slice(Math.max(0, i - 3), i + 4).join("\n");
}

const DASHBOARD_MARKUP = DASHBOARD.replace(/<script>[\s\S]*?<\/script>/g, "")
  .replace(/<style>[\s\S]*?<\/style>/g, "");

// ─── C1-01 ───────────────────────────────────────────────────────────────────

describe("C1-01 dashboard New run is goal-only; advanced run options stay in the CLI", () => {
  it("has no legacy run wizard and no browser control over run configuration", () => {
    expect(DASHBOARD).not.toContain('id="new-run-overlay"');
    expect(DASHBOARD).not.toContain("openNewRunModal");
    expect(DASHBOARD).not.toContain("startNewRun");
    for (const id of ["c-autonomy", "c-strategy", "c-project", "c-goal"]) expect(DASHBOARD).not.toContain(id);
    expect(DASHBOARD).not.toMatch(/(autonomy|strategy|skipSpec|specMaxRounds|providerStrategy)\s*:/);
  });

  it("only calls the exact approved run endpoints from the browser", () => {
    // The broad POST /api/run is not a browser surface; New run posts only the
    // goal and its one-time submission id to the canvas-mode adapter.
    expect(DASHBOARD).not.toContain("'/api/run'");
    expect(DASHBOARD).toContain("postMutation(withProject('/api/runs'), { goal:n.goal, submission_id:n.submissionId })");
    expect(DASHBOARD).toContain("/api/run/${encodeURIComponent(g.runId)}/cancel");
    // Spec answers and confirmation use only the execution-scoped routes shared
    // with `aegis spec-reply` / `aegis spec-confirm`; the run-scoped spec routes
    // are not browser surfaces.
    expect(DASHBOARD).not.toMatch(/\/api\/run\/[^\n]*spec-reply/);
    expect(DASHBOARD).not.toMatch(/\/api\/run\/[^\n]*spec-confirm/);
    expect(DASHBOARD).toContain("postMutation(specUrl(execution, 'spec-reply'), body)");
    expect(DASHBOARD).toContain("postMutation(specUrl(execution, 'spec-confirm'), { turn_id:turn })");
  });

  it("keeps the CLI as the parallel path for advanced run options", () => {
    expect(DASHBOARD_MARKUP).toContain("New run takes only a goal; advanced run options stay in");
    expect(DASHBOARD_MARKUP).toContain("aegis run --goal");
    expect(DASHBOARD).toContain("aegis run --goal \"…\" [--skip-spec] [--spec-max-rounds N]");
  });
});

// ─── C1-02 ───────────────────────────────────────────────────────────────────

describe("C1-02 dashboard does not present a nonfunctional provider configuration path", () => {
  it("has no Provider Settings page or provider form", () => {
    expect(DASHBOARD_MARKUP).not.toMatch(/Provider Settings/i);
    expect(DASHBOARD).not.toContain('id="provider-grid"');
    expect(DASHBOARD).not.toContain('id="settings-page"');
    expect(DASHBOARD).not.toContain("loadProviderSettings");
    expect(DASHBOARD).not.toContain("saveProviderSettings");
    expect(DASHBOARD).not.toContain("probeProvider");
  });

  it("never calls the provider settings endpoints from the browser", () => {
    expect(DASHBOARD).not.toContain("/api/settings/providers");
  });

  it("disables the Settings rail entry rather than routing to a dead page", () => {
    expect(DASHBOARD_MARKUP).toMatch(/<button[^>]*id="nav-settings"[^>]*disabled/);
    expect(DASHBOARD).not.toContain("'#/settings'");
    expect(DASHBOARD).not.toContain("showSettingsPage");
  });
});

// ─── C1-03 ───────────────────────────────────────────────────────────────────

describe("C1-03 dashboard still exposes the supported inspection surfaces", () => {
  it("keeps the read-only inspection panels", () => {
    for (const id of [
      "exec-grid",          // canvas: every execution in the project
      "policy-tbody",       // plan / policy table
      "dag-svg",            // plan DAG
      "audit-layers-list",  // three-layer audit detail
      "cost-tracker",       // cost breakdown
      "quality-badge",      // quality score
      "checkpoint-panel",   // checkpoints as evidence
      "timeline",           // audit event timeline
      "node-output-stream", // live node output
    ]) {
      expect(DASHBOARD, `missing inspection surface #${id}`).toContain(`id="${id}"`);
    }
  });

  it("keeps the read-only data sources", () => {
    for (const route of ["/api/projects", "/api/canvas", "/api/plan", "/healthz"]) {
      expect(DASHBOARD).toContain(route);
    }
    expect(DASHBOARD).toContain("EventSource");
  });

  it("keeps the C1 mutation helpers and the explicit G7 / operator-session extension", () => {
    expect(DASHBOARD_JS).toContain("requestApproval");
    expect(DASHBOARD_JS).toContain("cancelRun");
    expect(DASHBOARD_JS).toContain("const MUT_HEADERS");

    // Exactly two mutation helpers exist. POST carries only the shared
    // mutation headers — no per-request credential or identity header.
    expect(DASHBOARD_JS).toContain("async function postMutation(url, body){");
    expect(DASHBOARD_JS).toContain("method:'POST', headers:{...MUT_HEADERS}, body:JSON.stringify(body),");
    expect(DASHBOARD_JS).toContain("async function deleteMutation(url){");
    // DELETE is bound to the one charter route (operator-session disconnect).
    expect(DASHBOARD_JS).toContain("const OPERATOR_SESSION_PATH = '/api/operator-session';");
    expect(DASHBOARD_JS).toContain("if(mutationPath(url)!==OPERATOR_SESSION_PATH)");
    expect(DASHBOARD_JS).toContain("return jsonRequest(url, { method:'DELETE', headers:{...MUT_HEADERS} });");

    // Every mutation call site is enumerated. A new site, or a changed
    // target/body at an existing one, is a C1 surface expansion and must be
    // reviewed here rather than slipping in.
    const withoutDefinitions = DASHBOARD_JS
      .replace("async function postMutation(url, body){", "")
      .replace("async function deleteMutation(url){", "");
    const EXPECTED_POST_SITES = [
      "postMutation(challengeUrl, { action:decision, expectedBinding:binding })",
      // PA-2: Go also echoes the explicitly confirmed gated task ids (never authority).
      "postMutation(withProject('/approve'), { executionId:runId, decision, challengeId:challengeResponse.body.challengeId, expectedBinding:binding, ...(confirmedGatedTaskIds.length ? { confirmedGatedTaskIds } : {}) })",
      "postMutation(withProject(`/api/run/${encodeURIComponent(g.runId)}/cancel`), { executionId:runId })",
      // G7 feedback / owner acknowledgement / evaluator acceptance: intent-only body.
      "postMutation(url, body)",
      "postMutation(specUrl(execution, 'spec-reply'), body)",
      "postMutation(specUrl(execution, 'spec-confirm'), { turn_id:turn })",
      "postMutation(withProject('/api/runs'), { goal:n.goal, submission_id:n.submissionId })",
      // Operator identity connect (charter §4.1): the credential's only transport.
      "postMutation(operatorSessionUrl(), { credential })",
    ];
    expect(extractCalls(withoutDefinitions, "postMutation").sort()).toEqual([...EXPECTED_POST_SITES].sort());
    // Operator identity disconnect (charter §4.3) is the only DELETE call site.
    expect(extractCalls(withoutDefinitions, "deleteMutation")).toEqual(["deleteMutation(operatorSessionUrl())"]);

    // The browser allow-list admits the operator-session route and the
    // execution-scoped governance/spec leaves — and no longer the retired
    // per-run `/principal` credential route.
    expect(DASHBOARD_JS).toContain("path === OPERATOR_SESSION_PATH ||");
    expect(DASHBOARD_JS).toContain("/(acceptance|feedback|owner-signoff|spec-reply|spec-confirm)$/.test(path);");
    expect(DASHBOARD_JS).not.toMatch(/\|principal\||\(principal\|/);

    // The raw operator credential never rides on governance mutations.
    expect(DASHBOARD_JS).not.toContain("X-Aegis-Operator-Credential");
    expect(DASHBOARD_JS).not.toContain("operatorCredential");
    expect(DASHBOARD_JS.match(/\{ credential \}/g)).toEqual(["{ credential }"]);

    // Mutation methods are exactly one POST helper and one DELETE helper; any
    // additional POST/PUT/PATCH/DELETE literal or arbitrary optioned fetch is a
    // C1 surface expansion and must fail this guard.
    const mutationMethods = [...DASHBOARD_JS.matchAll(
      /\bmethod\s*:\s*['"](POST|PUT|PATCH|DELETE)['"]/gi,
    )].map((match) => match[1]?.toUpperCase());
    expect(mutationMethods).toEqual(["POST", "DELETE"]);

    const optionedFetches = extractCalls(DASHBOARD_JS, "fetch")
      .filter((call) => call.includes(","));
    expect(optionedFetches).toEqual(["fetch(url, options)"]);

    expect(DASHBOARD_JS).not.toContain("/api/execution/${encodeURIComponent(runId)}/cancel");
    expect(DASHBOARD_JS).not.toContain("/api/run/${encodeURIComponent(runId)}/spec-");
  });

  it("presents no execution-control or plan-write affordance", () => {
    for (const gone of [
      "sendApproval",
      "sendNodeControl",
      "pauseSelectedNode",
      "resumeSelectedNode",
      "resumeFromCheckpoint",
      "dagSaveChanges",
      "dagValidateRemote",
      "toggleDagEditMode",
    ]) {
      expect(DASHBOARD, `${gone} must not survive`).not.toContain(gone);
    }
  });

  it("labels the surviving surfaces truthfully", () => {
    expect(DASHBOARD).toContain("Approve");
    expect(DASHBOARD).toContain("Reject");
    expect(DASHBOARD).toContain("Required capabilities");
    expect(DASHBOARD).toContain("requirements ceiling; not an authority grant");
    expect(DASHBOARD_MARKUP).toContain("Resume is not available in Public Alpha");
    expect(DASHBOARD_MARKUP).toContain("Read-only in Public Alpha");
  });
});

// ─── C1-04 ───────────────────────────────────────────────────────────────────

describe("C1-04 verification vocabulary remains truthful", () => {
  it("keeps the three persisted states and the read-side legacy state", () => {
    for (const state of ["UNVERIFIED", "SKIPPED", "UNKNOWN_LEGACY"]) {
      expect(DASHBOARD).toContain(state);
    }
    expect(README).toContain("`VERIFIED`");
    expect(README).toContain("`UNVERIFIED`");
    expect(README).toContain("`SKIPPED`");
    expect(README).toContain("UNKNOWN_LEGACY");
  });

  it("renders the projected verification state instead of inferring it", () => {
    expect(DASHBOARD).toContain("verificationState");
    expect(DASHBOARD).toContain(
      "do not infer\n    // verification from score, badge, completion, or missing audit rows.",
    );
  });

  it("never equates VERIFIED with reviewer approval", () => {
    for (const [name, text] of CURRENT_DOCS) {
      expect(text, `${name} must not equate VERIFIED with approval`).not.toMatch(
        /VERIFIED[^.\n]{0,40}(reviewer approved|approved by the reviewer|means approved)/i,
      );
    }
    expect(README).toContain("verified_pass");
    expect(README).toContain("verified_fail");
    expect(README).toMatch(/VERIFIED[^\n]*means \*reviewed\*, \*\*not\*\* \*approved\*/);
  });
});

// ─── C1-05 ───────────────────────────────────────────────────────────────────

describe("C1-05 README states the Claude Code CLI requirement truthfully", () => {
  it("marks the Claude Code CLI as required, not optional", () => {
    expect(README).toMatch(/\*\*Claude Code CLI\*\*[^\n]*\*\*required\*\*/);
    expect(README).not.toMatch(/\(Optional\) Claude Code CLI/);
  });

  it("does not offer an HTTP-API execution fallback", () => {
    expect(README).not.toMatch(/direct HTTP API executor is\s*\n?\s*the fallback/);
    expect(README).not.toMatch(/no claude CLI required/i);
    expect(README).toMatch(
      /there is no\s*\n?\s*supported HTTP-API or alternative-provider execution path in this preview/,
    );
  });

  it("requires runtime/auth configuration before a real run and promises no fixture fallback", () => {
    expect(README).toMatch(/authenticated/i);
    expect(README).toMatch(/fails closed/i);
    expect(README).toMatch(/never falls back to a fixture, mock, or\s*\n?\s*recorded executor/);
  });

  it("states that independent review can fail closed", () => {
    expect(README).toContain("Model review can fail closed"); // F5 A0 C-D-README-384 (externally accepted copy)
    expect(README).toMatch(/does \*\*not\*\* fall back\s*\n?to self-review/);
    expect(README).toContain(
      "a model review is required, but the current\nmodel constraints do not leave an eligible reviewer", // F5 A0 accepted README copy
    );
  });

  it("documents the build step the CLI actually needs", () => {
    expect(README).toMatch(/npm run build\s+# required/);
  });
});

// ─── C1-06 ───────────────────────────────────────────────────────────────────

describe("C1-06 README Quick Start includes plan approval", () => {
  it("documents the goal → plan → human approval → execution sequence", () => {
    const quickStart = README.slice(
      README.indexOf("## Quick Start"),
      README.indexOf("## Execution runtime"),
    );
    expect(quickStart).toContain("Approve the plan (required)");
    expect(quickStart).toContain("aegis await-approval");
    expect(quickStart).toContain("waiting_for_approval");
    expect(quickStart).toMatch(/advances the run to its \*\*next gate\*\*, not to completion/);
  });

  it("keeps spec confirmation and plan approval as two separate gates", () => {
    expect(README).toMatch(/spec confirmation decides \*\*what\*\* is\s*\n?built, plan approval decides \*\*how\*\*/);
  });

  it("states the actual unsupported-control boundary", () => {
    // A run starts from its goal alone on either surface; only the retained
    // spec-refinement options are accepted by the CLI.
    expect(README).toContain(
      "- a run starts from its goal alone — the dashboard's **New run**\n  (`aegis dashboard --canvas`) or `aegis run --goal` — and Aegis supplies the\n  run's configuration; `aegis run --goal` accepts `--skip-spec` and\n  `--spec-max-rounds`, while `--autonomy` and `--strategy` are refused because\n  they have no effect on governed execution;",
    );
    expect(README).toContain(
      "semantics. Plan/DAG editing and provider\n  configuration are not implemented as supported product controls.",
    );
    expect(README).not.toContain("the dashboard cannot start a new run");
  });

  it("does not describe plan editing or provider configuration as CLI-supported", () => {
    for (const [name, text] of [
      ["README.md", README],
      ["CHANGELOG.md", CHANGELOG],
      ["docs/ROADMAP.md", ROADMAP],
      ["docs/demo.md", DEMO],
    ] as const) {
      expect(text, `${name} must not claim plan editing is CLI-only`).not.toMatch(
        /(?:plan(?:\/DAG)? editing|DAG editing)[^.]{0,120}\bCLI[- ]only\b/i,
      );
      expect(text, `${name} must not claim provider configuration is CLI-only`).not.toMatch(
        /provider configuration[^.]{0,120}\bCLI[- ]only\b/i,
      );
    }
    expect(DASHBOARD).not.toMatch(/(?:plan(?:\/DAG)? editing|provider configuration)[^\n.]{0,120}\bCLI[- ]only\b/i);
    expect(DASHBOARD).toContain("Plan/DAG editing and provider configuration are not implemented");
    expect(DEMO).toContain("Plan/DAG editing and provider configuration are not implemented as supported");
  });

  it("describes feedback evidence separately from reviewed-artifact binding", () => {
    expect(CHANGELOG).toMatch(/Acceptance records carry their exact target\s+artifact and snapshot bindings/);
    expect(CHANGELOG).toMatch(/owner signoff carries the exact reviewed\s+target plus eligibility evidence/i);
    expect(CHANGELOG).toMatch(/operator feedback carries project,\s+execution, principal, kind, and comment evidence with its own digest/);
    expect(CHANGELOG).not.toContain("each bound to the exact reviewed artifact and\n  its digest at signoff time");
  });

  it("does not imply a public clone is available", () => {
    expect(README).not.toContain("git clone https://github.com/NovumOrbis/aegis");
  });
});

// ─── C1-07 ───────────────────────────────────────────────────────────────────

describe("C1-07 no multi-provider execution claim remains in current docs", () => {
  /** Provider names may appear as catalog/metadata knowledge, never as a supported runtime. */
  it("makes no unqualified multi-provider execution claim", () => {
    for (const [name, text] of CURRENT_DOCS) {
      expect(text, `${name}`).not.toMatch(
        /\*\*Multi-Provider Support\*\* — Anthropic, OpenAI, DeepSeek, Ollama/,
      );
      expect(text, `${name}`).not.toMatch(/switchable per node/);
    }
  });

  it("qualifies every surviving provider mention", () => {
    const providerRe = /(OpenAI|DeepSeek|Ollama)/g;
    for (const [name, text] of CURRENT_DOCS) {
      const lines = productRegion(name, text).split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? "";
        if (!providerRe.test(line)) continue;
        providerRe.lastIndex = 0;
        const window = claimWindow(lines, i);
        expect(
          /not in Public Alpha|NOT AVAILABLE IN PUBLIC ALPHA|not available|Claude Code CLI only|experimental|fails closed|Planned|roadmap|OpenAI-compatible API server|OpenAI protocol|OpenAI-Compatible API Server|OpenAI Chat Completions/i.test(
            window,
          ),
          `${name}:${i + 1} has an unqualified provider claim: ${line.trim()}`,
        ).toBe(true);
      }
    }
  });

  it("marks the roadmap's planned section as unavailable", () => {
    const planned = ROADMAP.slice(ROADMAP.indexOf("## Planned — Phase 3"));
    expect(planned).toMatch(
      /\*\*planned work, not available in this\s*\n?>?\s*preview\*\*/,
    );
    expect(planned).toContain("Nothing below describes a capability you can use today.");
  });

  it("states the default executable runtime and the experimental exception explicitly", () => {
    expect(README).toMatch(/\*\*Claude Code CLI\*\* on this machine by\s+default\. \*\*Experimental:\*\*/);
    expect(ARCHITECTURE).toMatch(/this preview executes on the Claude Code CLI by\s*\n?>?\s*default, with experimental text-only Codex and DeepSeek workers/);
  });
});

// ─── C1-08 ───────────────────────────────────────────────────────────────────

describe("C1-08 no current-Alpha checkpoint/MoA/resume claim remains", () => {
  const CAPABILITY_CLAIMS = [
    /checkpoint recovery/i,
    /Checkpoint & Resume/i,
    /Mixture-of-Agents/i,
    /\bMoA\b/,
    /recursive orchestration/i,
  ];

  it("qualifies every capability claim", () => {
    for (const [name, text] of CURRENT_DOCS) {
      const lines = productRegion(name, text).split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? "";
        if (!CAPABILITY_CLAIMS.some((re) => re.test(line))) continue;
        const window = claimWindow(lines, i);
        expect(
          /not in Public Alpha|NOT AVAILABLE IN PUBLIC ALPHA|Not available|not available|capability disabled|disabled|Planned|roadmap|evidence only/i.test(
            window,
          ),
          `${name}:${i + 1} has an unqualified capability claim: ${line.trim()}`,
        ).toBe(true);
      }
    }
  });

  it("names the disabled capabilities in the README", () => {
    const table = README.slice(README.indexOf("## Not available in this preview"));
    for (const claim of [
      "multi-provider execution",
      "Remote execution",
      "Checkpoint resume",
      "Automatic retry",
      "MoA",
      "Recursive orchestration",
    ]) {
      expect(table).toContain(claim);
    }
  });

  it("does not describe the HTTP surface as a remote execution path", () => {
    expect(README).toMatch(
      /The dashboard HTTP surface is a local loopback application\/API for the supported interactive workflow/,
    );
    expect(README).toContain("run creation, spec interaction, approval/governance actions, cancellation, and status/inspection");
    expect(README).toContain("not a remote execution service/API");
    expect(README).toContain("diagnostic GET endpoints are not stable public APIs");
  });
});

// ─── C1-09 ───────────────────────────────────────────────────────────────────

describe("C1-09 docs/verification/** is byte-identical to the base", () => {
  /** Recorded from an earlier base commit. */
  const FROZEN: Readonly<Record<string, string>> = {
    "F5-cancel-chain-break-investigation.md":
      "f4fcd67544a94cf28e106d9119fe83dfd46b026708dc56d83ab9582051aef400",
    "F5-lock-hardening-audit.md":
      "504058e86e7fbc57741550bbbb5f629f4fdaf6d2f26ee182fbcbd2971b25fde5",
    "F6-judge-degradation-investigation.md":
      "0bd6ddc1660e9f32a9855fd406ca9c5210562b31a9b3a1603026f73c151facdd",
    "W0.1-report.md":
      "55506ebcf705f6022ede360f31e3c65f6b3e1a6eb588a1a249cb98d7289d9f84",
    "capability-enforcement.md":
      "16273beccad51a2838339d74b1780af852e8a96364ac912e46c04b9559c79bc5",
    "full-roadmap-and-execution-readiness-audit-2026-07.md":
      "2ff5be020cde3f9391b43490fa424f24c17953f5f1e7aa6d5a4ee03f3a086cc5",
    "hd-b2-1-residual-ratification.md":
      "3049dadc3dcc6c4c17e379dba31f240b3b6ca34a4dd52436062396bdef440ad3",
    "p0-b1-pr15-decomposition-manifest.md":
      "691148ff2c0c8d52f55b0dfb04075feb6a362deb4d75aacac70e6f198c0d0d0e",
    "p0-b1-s1-v2-traceability-matrix.md":
      "9847374709a5c55222b1a41bf5cce9d7c13c1faeacec27404b13bef041568213",
    "p0-r5-privacy-rewrite-receipt.md":
      "1db414d7f738b180150fb53f6341149baae03b95a673c9a186a7492a2f59e3a3",
    "phase-0-closure-audit-protocol.md":
      "2e4de54cb9d8424c50c0336e5d8deeef063b264c8ca82f872bfc29a72b0c382e",
    "platform-capability-record.md":
      "227c035688240fd669d359ba4263e0a0409eaaf7cb476f41996ec1d23ad15977",
    "s1-v2-remediation-findings.md":
      "7afce4d9adad081c18107c825b1f5459ec11afc99edce3971d9e319cd491213a",
    "w2.7-completion-gap-audit.md":
      "8f7d127425a449fa6a51007c90ad0b81ebab3f0077051b2fc70cc46a1ecd9431",
  };

  function sha256(path: string): string {
    return execFileSync("shasum", ["-a", "256", path], { encoding: "utf8" }).split(" ")[0] ?? "";
  }

  it("contains exactly the frozen file set", () => {
    const dir = join(ROOT, "docs", "verification");
    const present = readdirSync(dir)
      .filter((f) => statSync(join(dir, f)).isFile())
      .sort();
    expect(present).toEqual(Object.keys(FROZEN).sort());
  });

  it("leaves every historical receipt unmodified", () => {
    for (const [file, digest] of Object.entries(FROZEN)) {
      expect(sha256(join(ROOT, "docs", "verification", file)), `${file} was modified`).toBe(digest);
    }
  });
});

// ─── C1-10 ───────────────────────────────────────────────────────────────────

describe("C1-10 the private historical repo is not described as already-public Alpha", () => {
  it("states the publication boundary in the README", () => {
    expect(README).toContain("## Publication status");
    expect(README).toMatch(/\*\*private development repository\*\*/);
    expect(README).toMatch(/not the public distribution surface and is\s*\n?not published/);
    expect(README).toMatch(/has \*\*not been published\*\*/);
    expect(README).toMatch(/privacy-clean export/);
  });

  it("does not present a public clone or install command", () => {
    expect(README).not.toMatch(/git clone [^\n]*github\.com/);
    expect(README).not.toMatch(/npm install -g aegis\b/);
  });
});
