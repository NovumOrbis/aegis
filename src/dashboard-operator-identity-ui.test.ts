/**
 * Operator Identity R1 — frontend contract (charter §5, §6, §9, §11 OI-03,
 * OI-04, OI-05, OI-06, OI-07, OI-09, OI-10, OI-11, OI-16, OI-26, OI-27).
 *
 * Runs the shipped dashboard script in a small deterministic browser harness.
 * The server is a stub: these tests prove what the page presents and sends,
 * never that the backend admits or refuses anything. Backend admission is
 * covered by the real-server suites.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { runInNewContext } from "node:vm";

const HTML = readFileSync(new URL("../bin/dashboard.html", import.meta.url), "utf8");
const SCRIPT = [...HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)][1]?.[1] ?? "";

const CREDENTIAL = "op_" + "c0ffee".repeat(10) + "abcd";
const PRINCIPAL_ID = "0d7c1f4e-2b8a-4c61-9e3f-5a6b7c8d9e01";

type FakeResponse = { ok: boolean; status: number; body?: unknown };
interface FakeElement {
  id: string; innerHTML: string; textContent: string; value: string;
  hidden: boolean; disabled: boolean; open: boolean;
  attrs: Record<string, string>; listeners: Record<string, Array<(e: unknown) => void>>;
  [key: string]: unknown;
}

function harness(options: { mode?: "canvas" | "detail" } = {}) {
  const elements = new Map<string, FakeElement>();
  let focused: string | null = null;
  const element = (id: string): FakeElement => {
    let e = elements.get(id);
    if (!e) {
      const created: FakeElement = {
        id, innerHTML: "", textContent: "", value: "", hidden: false, disabled: false, open: false,
        attrs: {}, listeners: {}, dataset: {},
        classList: { add() {}, remove() {}, contains() { return false; } },
        focus() { focused = id; },
        setAttribute(k: string, v: unknown) { created.attrs[k] = String(v); },
        getAttribute(k: string) { return created.attrs[k]; },
        addEventListener(type: string, fn: (e: unknown) => void) { (created.listeners[type] ??= []).push(fn); },
        showModal() { created.open = true; },
        close() { created.open = false; },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        getBoundingClientRect() { return { left: 16, bottom: 90 }; },
      };
      e = created;
      elements.set(id, e);
    }
    return e;
  };
  const document = {
    activeElement: null, visibilityState: "visible",
    documentElement: element("document-element"),
    addEventListener() {},
    getElementById: element,
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  const location = { href: "http://127.0.0.1:4317/", hash: "" };
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: string | undefined }> = [];
  const queue: FakeResponse[] = [];
  const session: { current: FakeResponse } = { current: { ok: true, status: 200, body: { state: "missing" } } };
  const toasts: string[] = [];
  const storage = new Proxy({}, { get() { throw new Error("browser storage must not be used"); } });
  const context: Record<string, unknown> = {
    console, document, location, navigator: { maxTouchPoints: 0 },
    window: { location, innerWidth: 1280, addEventListener() {}, matchMedia() { return { matches: false }; } },
    localStorage: storage, sessionStorage: storage, indexedDB: storage,
    URL, Date, Error, JSON, Map, Set, Object, Array, Math, Number, String, RegExp, Promise,
    encodeURIComponent, decodeURIComponent, isFinite, isNaN,
    queueMicrotask: (fn: () => void) => fn(),
    fetch: async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
      const method = init?.method ?? "GET";
      calls.push({ url, method, headers: init?.headers ?? {}, body: init?.body });
      const path = new URL(url, location.href).pathname;
      const next = path === "/api/operator-session" && method === "GET"
        ? session.current
        : (queue.shift() ?? { ok: true, status: 200, body: {} });
      return { ok: next.ok, status: next.status, json: async () => { if (next.body === undefined) throw new Error("empty"); return next.body; } };
    },
    requestAnimationFrame() { return 1; }, cancelAnimationFrame() {}, setTimeout, clearTimeout,
    __toasts: toasts,
  };
  const application = SCRIPT.replace(/\nboot\(\);\s*$/, "\n");
  runInNewContext(`${application}
this.__t = { app, hg, operatorDialog, humanGovernancePanel, humanGovernanceState, submitHumanGovernance,
  operatorIndicator, operatorAction, loadOperatorSession, connectOperatorIdentity, disconnectOperatorIdentity,
  openOperatorDialog, closeOperatorDialog, mutationAllowed, deleteMutation, operatorProjection, ownerAckStatus,
  safeErrorCode, viewRun, switchProject };`, context);
  runInNewContext(`render = () => {}; scheduleRender = () => {}; toast = (m) => __toasts.push(m);
    loadGovernance = async () => globalThis.__t.app.governance; loadCanvas = async () => {}; connectCanvas = () => {};`, context);
  const t = context.__t as Record<string, any>;
  if (options.mode) t.app.mode = options.mode;
  return {
    t, app: t.app, hg: t.hg, calls, session, toasts, element,
    focused: () => focused,
    enqueue: (r: FakeResponse) => { queue.push(r); },
    writes: () => calls.filter(c => c.method !== "GET"),
  };
}

const target = (n = 1) => ({
  artifact: { artifact_id: `artifact_${n}`, artifact_digest: String(n).repeat(64).slice(0, 64), artifact_path: `out/${n}.md` },
  snapshot: { snapshot_digest: "e".repeat(64), verification_state: "VERIFIED", execution_state: "completed" },
});
const keyOf = (t: ReturnType<typeof target>) => [t.artifact.artifact_id, t.artifact.artifact_digest, t.snapshot.snapshot_digest].join("|");
function governance(overrides: Record<string, unknown> = {}) {
  return {
    executionId: "exec-1", state: "completed", auditIntegrity: "verified", auditIntegrityCode: "ok",
    acceptance: { semantic: { status: "no_evaluation" }, records: [], conflicts: false, untrusted: false },
    reviewTargets: [target()],
    humanEvidence: { feedback: [], ownerAcknowledgements: [], integrity: "valid", authorityEffect: "none" },
    ...overrides,
  };
}
function connectedBody(ownerEligible = true, extra: Record<string, unknown> = {}) {
  return { state: "connected", principal: { principal_id: PRINCIPAL_ID, display_name: "Mira Chen" }, ownerEligible, expiresAt: "2026-09-25T10:00:00.000Z", ...extra };
}
async function connectedHarness(ownerEligible = true) {
  const h = harness();
  h.app.runId = "exec-1";
  h.app.governance = governance();
  h.session.current = { ok: true, status: 200, body: connectedBody(ownerEligible) };
  await h.t.loadOperatorSession();
  return h;
}
const buttons = (html: string) => [...html.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)].map(m => m[1]!.replace(/<[^>]+>/g, "").trim());

describe("OI-03 / OI-26 — no raw credential on the normal Run page", () => {
  it("retires the inline credential form, the credential header and the /principal route", () => {
    for (const gone of ["operatorCredential", "X-Aegis-Operator-Credential", 'id="operator-credential"',
      "Paste provisioned credential", "Stable operator identity", "Forget credential", 'data-human="principal"']) {
      expect(HTML, gone).not.toContain(gone);
    }
    const h = harness();
    expect(h.t.mutationAllowed("/api/execution/exec-1/principal")).toBe(false);
    expect(h.t.mutationAllowed("/api/operator-session")).toBe(true);
  });

  it("keeps the only credential field inside the on-demand connection dialog, with no name to submit", () => {
    const passwordFields = [...HTML.matchAll(/<input[^>]*type="password"[^>]*>/g)].map(m => m[0]);
    expect(passwordFields).toHaveLength(1);
    expect(passwordFields[0]).toContain('id="op-credential"');
    expect(passwordFields[0]).not.toMatch(/\sname=|\svalue=|data-/);
    // Static markup never contains it: it exists only while the dialog is open.
    const markup = HTML.replace(/<script>[\s\S]*?<\/script>/g, "");
    expect(markup).not.toContain("op-credential");
    expect(markup).toContain('<div id="operator-dialog-root"></div>');
  });

  it("renders the connected Run page with no credential input, value or principal id", async () => {
    const h = await connectedHarness();
    h.app.run = { executionId: "exec-1", phase: "review", plan: { goal: "inspect", nodeCount: 1, riskLevel: "L2" }, nodes: {}, waves: [], cost: {} };
    h.app.route = { name: "run", id: "exec-1" }; h.app.sub = "lead";
    const page = h.t.viewRun();
    expect(page).toContain("Human governance");
    expect(page).not.toMatch(/type="password"|op-credential|X-Aegis-Operator/);
    expect(page).not.toContain(PRINCIPAL_ID);
    expect(page).not.toMatch(/credential/i);
  });

  it("never touches browser storage", () => {
    expect(SCRIPT).not.toMatch(/localStorage|sessionStorage|indexedDB/);
  });
});

describe("OI-04 — only the safe operator projection is kept", () => {
  it("drops every field outside the charter's session projection", async () => {
    const h = harness();
    h.session.current = { ok: true, status: 200, body: connectedBody(true, {
      credential: CREDENTIAL, credential_id: "cred-1", digest: "d".repeat(64), grant_id: "grant-1",
      registry_revision: 7, role: "admin", handle: "f".repeat(64),
    }) };
    await h.t.loadOperatorSession();
    expect(h.app.operator).toEqual({ state: "connected", principal: { principal_id: PRINCIPAL_ID, display_name: "Mira Chen" }, ownerEligible: true, expiresAt: "2026-09-25T10:00:00.000Z" });
    expect(JSON.stringify(h.app)).not.toMatch(/cred-1|grant-1|registry_revision|admin|c0ffee|f{64}/);
  });

  it.each([
    [{ ok: true, status: 200, body: { state: "missing" } }, "missing"],
    [{ ok: true, status: 200, body: { state: "expired" } }, "expired"],
    [{ ok: false, status: 409, body: { error: "principal_registry_busy" } }, "busy"],
    [{ ok: false, status: 503, body: { error: "identity_authority_unavailable" } }, "unavailable"],
    [{ ok: true, status: 200, body: { state: "connected", principal: { display_name: "x" } } }, "unavailable"],
    [{ ok: true, status: 200, body: { state: "owner" } }, "unavailable"],
    [{ ok: false, status: 0 }, "unavailable"],
  ] as Array<[FakeResponse, string]>)("maps a session read to the %# fail-closed state", async (response, state) => {
    const h = harness();
    h.session.current = response;
    await h.t.loadOperatorSession();
    expect(h.app.operator.state).toBe(state);
    expect(h.app.operator.principal).toBeNull();
    expect(h.app.operator.ownerEligible).toBe(false);
  });

  it("treats only a literal true as owner eligibility", async () => {
    const h = harness();
    h.session.current = { ok: true, status: 200, body: connectedBody(true, { ownerEligible: "true" }) };
    await h.t.loadOperatorSession();
    expect(h.app.operator.ownerEligible).toBe(false);
  });

  it("scopes the session read to the selected project in canvas mode, and re-reads it on project switch", async () => {
    const h = await connectedHarness();
    h.app.project = "alpha";
    await h.t.loadOperatorSession();
    expect(h.calls.at(-1)!.url).toBe("/api/operator-session?project=alpha");
    h.t.switchProject("beta", false);
    // Owner eligibility is project-specific; nothing from the old project survives.
    expect(h.calls.at(-1)!.url).toBe("/api/operator-session?project=beta");
    const detail = harness({ mode: "detail" });
    detail.app.project = "alpha";
    await detail.t.loadOperatorSession();
    expect(detail.calls.at(-1)!.url).toBe("/api/operator-session");
  });

  it("ignores a session read that a newer read or a project switch superseded", async () => {
    const h = await connectedHarness();
    h.session.current = { ok: true, status: 200, body: { state: "missing" } };
    const staleProject = h.t.loadOperatorSession();
    h.app.projectEpoch++;
    await staleProject;
    expect(h.app.operator.state).toBe("connected");
    const older = h.t.loadOperatorSession();
    h.session.current = { ok: true, status: 200, body: { state: "expired" } };
    const newer = h.t.loadOperatorSession();
    await Promise.all([older, newer]);
    expect(h.app.operator.state).toBe("expired");
  });
});

describe("Human governance panel states (charter §5)", () => {
  it("IDENTITY CONNECTED: display name, feedback and owner state — principal id stays out", async () => {
    const h = await connectedHarness();
    const html = h.t.humanGovernancePanel();
    expect(h.t.humanGovernanceState(h.app.governance)).toBe("connected");
    expect(html).toContain("Mira Chen");
    expect(html).toContain('id="human-comment"');
    expect(html).toContain('placeholder="Write feedback…"');
    expect(buttons(html)).toContain("Submit feedback");
    expect(html).toContain("Ready to acknowledge");
    expect(html).not.toContain(PRINCIPAL_ID);
    // One feedback action; the operator/pilot selector lives inside the evidence details.
    expect(buttons(html).filter(b => /feedback/i.test(b))).toEqual(["Submit feedback"]);
    const details = html.slice(html.indexOf('id="hg-evidence"'));
    expect(details).toContain('id="hg-kind"');
  });

  it("IDENTITY NOT CONNECTED: explains, offers Connect identity, and presents no mutation control", async () => {
    const h = harness();
    h.app.runId = "exec-1"; h.app.governance = governance();
    await h.t.loadOperatorSession();
    const html = h.t.humanGovernancePanel();
    expect(html).toContain("Operator identity required");
    expect(html).toContain("Governance actions require a verified operator identity.");
    expect(buttons(html)).toEqual(["Connect identity"]);
    expect(html).not.toMatch(/<textarea|<select|<input/);
    // Evidence stays inspectable read-only.
    expect(html).toContain("Review evidence");
    expect(html).toContain("artifact_1");
  });

  it("IDENTITY EXPIRED: asks for a deliberate reconnect and presents no mutation control", async () => {
    const h = harness();
    h.app.runId = "exec-1"; h.app.governance = governance();
    h.session.current = { ok: true, status: 200, body: { state: "expired" } };
    await h.t.loadOperatorSession();
    const html = h.t.humanGovernancePanel();
    expect(html).toContain("Operator connection expired");
    expect(html).toContain("Connect again to use governance actions.");
    expect(buttons(html)).toEqual(["Reconnect identity"]);
    expect(html).not.toMatch(/<textarea|<select|<input/);
  });

  it.each([["busy", 409, "principal_registry_busy", "temporarily busy"], ["unavailable", 503, "identity_authority_unavailable", "unavailable"]])(
    "IDENTITY %s: nothing is authorised from cached identity", async (_state, status, error, copy) => {
      const h = await connectedHarness();
      h.session.current = { ok: false, status, body: { error } };
      await h.t.loadOperatorSession();
      const html = h.t.humanGovernancePanel();
      expect(html).toContain(copy);
      expect(buttons(html)).toEqual(["Try again"]);
      expect(html).not.toContain("Mira Chen");
    });

  it("OI-09 / OI-10 / OI-27 AUDIT INTEGRITY INVALID: the whole action surface is replaced, connected or not", async () => {
    for (const sessionBody of [connectedBody(true), { state: "missing" }, { state: "expired" }]) {
      const h = harness();
      h.app.runId = "exec-1";
      h.session.current = { ok: true, status: 200, body: sessionBody };
      await h.t.loadOperatorSession();
      h.app.governance = governance({ state: "audit_integrity_failed", auditIntegrity: "failed", auditIntegrityCode: "audit_integrity_failed", reviewTargets: [], humanEvidence: { feedback: [], ownerAcknowledgements: [], integrity: "invalid" } });
      const html = h.t.humanGovernancePanel();
      expect(h.t.humanGovernanceState(h.app.governance)).toBe("audit_invalid");
      expect(html).toContain("Governance unavailable");
      expect(html).toContain("The audit chain could not be verified.");
      expect(html).toContain("Human-governance actions are disabled until integrity is restored.");
      expect(buttons(html)).toEqual(["View audit details"]);
      expect(html).not.toMatch(/<textarea|<input|<select|<details/);
      expect(html).not.toMatch(/<[^>]*\sdisabled[\s>=]/);
      expect(html).not.toMatch(/Connect identity|Reconnect|Refresh|Submit feedback|Acknowledge|Accept as evaluator|Mira Chen/);
    }
  });

  it("fails closed on audit failure even if only one audit field says so", async () => {
    const h = await connectedHarness();
    for (const g of [
      governance({ auditIntegrity: "failed" }),
      governance({ state: "audit_integrity_failed" }),
      governance({ auditIntegrityCode: "audit_integrity_failed" }),
      governance({ auditIntegrity: undefined }),
    ]) expect(h.t.humanGovernanceState(g)).toBe("audit_invalid");
  });

  it("OI-11 human evidence invalid (or missing) uses the same unavailable treatment", async () => {
    const h = await connectedHarness();
    for (const humanEvidence of [{ feedback: [], ownerAcknowledgements: [], integrity: "invalid" }, undefined]) {
      h.app.governance = governance({ humanEvidence });
      const html = h.t.humanGovernancePanel();
      expect(html).toContain("Governance evidence could not be verified.");
      expect(buttons(html)).toEqual(["View audit details"]);
      expect(html).not.toMatch(/<textarea|<input|<select/);
    }
  });

  it("View audit details opens the run's Activity surface and exposes no repair action", async () => {
    const h = await connectedHarness();
    h.app.governance = governance({ auditIntegrity: "failed" });
    h.app.sub = "lead";
    await h.t.submitHumanGovernance({ dataset: { human: "audit-details" }, disabled: false });
    expect(h.app.sub).toBe("activity");
    expect(h.focused()).toBe("run-sub-activity");
    expect(h.writes()).toHaveLength(0);
  });
});

describe("OWNER ACKNOWLEDGEMENT state (charter §6.6)", () => {
  it("is a state first: not required, not available, ready, acknowledged", async () => {
    const h = await connectedHarness(false);
    expect(h.t.ownerAckStatus(governance({ reviewTargets: [] })).label).toBe("Not required");
    expect(h.t.ownerAckStatus(governance()).label).toBe("Not available for this project");
    let html = h.t.humanGovernancePanel();
    expect(html).not.toMatch(/Acknowledge as owner|data-human="owner-signoff"/);

    h.session.current = { ok: true, status: 200, body: connectedBody(true) };
    await h.t.loadOperatorSession();
    expect(h.t.ownerAckStatus(governance()).label).toBe("Ready to acknowledge");
    html = h.t.humanGovernancePanel();
    // The action sits inside Review evidence, beside the exact digest and snapshot.
    const evidence = html.slice(html.indexOf('id="hg-evidence"'));
    expect(evidence).toContain("Acknowledge as owner…");
    const card = evidence.slice(evidence.indexOf('class="hg-tgt"'));
    expect(card.indexOf(target().artifact.artifact_digest)).toBeLessThan(card.indexOf("Acknowledge as owner…"));
    expect(card).toContain(target().snapshot.snapshot_digest);
    expect(html.slice(0, html.indexOf('id="hg-evidence"'))).not.toContain('data-human="arm-ack"');

    const ack = { principal: { principal_id: PRINCIPAL_ID, display_name: "Mira Chen" }, comment: "ok", recorded_at: "2026-09-24T00:00:00Z",
      review_target: { target_execution: "exec-1", artifact_id: "artifact_1", artifact_digest: target().artifact.artifact_digest, snapshot_digest: target().snapshot.snapshot_digest } };
    h.app.governance = governance({ humanEvidence: { feedback: [], ownerAcknowledgements: [ack], integrity: "valid" } });
    expect(h.t.ownerAckStatus(h.app.governance).label).toBe("Acknowledged");
    expect(h.t.humanGovernancePanel()).not.toContain("Acknowledge as owner…");
  });

  it("a newer snapshot of the same artifact is ready again — historical acknowledgements stay read-only", async () => {
    const h = await connectedHarness(true);
    const old = { principal: { display_name: "Mira Chen" }, comment: "earlier", recorded_at: "2026-09-20T00:00:00Z",
      review_target: { target_execution: "exec-1", artifact_id: "artifact_1", artifact_digest: target().artifact.artifact_digest, snapshot_digest: "0".repeat(64) } };
    h.app.governance = governance({ humanEvidence: { feedback: [], ownerAcknowledgements: [old], integrity: "valid" } });
    expect(h.t.ownerAckStatus(h.app.governance).label).toBe("Ready to acknowledge");
    expect(h.t.humanGovernancePanel()).toContain("Owner acknowledgements (1)");
  });

  it("OI-16 a browser-side eligibility flag is presentation only — the request carries no owner field", async () => {
    const h = await connectedHarness(false);
    h.app.operator.ownerEligible = true; // simulated tampering
    await h.t.submitHumanGovernance({ dataset: { human: "arm-ack", target: keyOf(target()) }, disabled: false });
    h.element("owner-note").value = "reviewed";
    h.enqueue({ ok: false, status: 403, body: { error: "OWNER_INELIGIBLE" } });
    await h.t.submitHumanGovernance({ dataset: { human: "owner-signoff", target: keyOf(target()) }, disabled: false });
    const body = JSON.parse(h.writes()[0]!.body!);
    expect(Object.keys(body).sort()).toEqual(["comment", "kind", "review_target"]);
    expect(Object.keys(body.review_target).sort()).toEqual(["artifact_digest", "artifact_id", "snapshot_digest", "target_execution"]);
    expect(h.hg.message.text).toBe("This operator cannot acknowledge for the selected project.");
  });

  it("stale evidence resets the armed acknowledgement and never retries", async () => {
    const h = await connectedHarness(true);
    await h.t.submitHumanGovernance({ dataset: { human: "arm-ack", target: keyOf(target()) }, disabled: false });
    expect(h.focused()).toBe("owner-note");
    h.element("owner-note").value = "reviewed";
    h.enqueue({ ok: false, status: 409, body: { error: "OWNER_TARGET_STALE" } });
    await h.t.submitHumanGovernance({ dataset: { human: "owner-signoff", target: keyOf(target()) }, disabled: false });
    expect(h.hg.message.text).toBe("The reviewed evidence changed. Review the latest evidence before acknowledging.");
    expect(h.hg.ackTarget).toBeNull();
    expect(h.hg.evidenceOpen).toBe(true);
    expect(h.writes()).toHaveLength(1);
  });

  it("a control for a target that is no longer projected sends nothing", async () => {
    const h = await connectedHarness(true);
    await h.t.submitHumanGovernance({ dataset: { human: "accept", target: "artifact_9|x|y" }, disabled: false });
    expect(h.writes()).toHaveLength(0);
    expect(h.hg.message.text).toContain("The reviewed evidence changed");
  });
});

describe("GOVERNANCE ACTION SUCCESS / ERROR (charter §6.5, §6.9)", () => {
  it("feedback sends intent only, to the execution route, with no identity header", async () => {
    const h = await connectedHarness();
    h.element("human-comment").value = "  Looks right.  ";
    h.enqueue({ ok: true, status: 201, body: { recorded: {}, governance: {} } });
    await h.t.submitHumanGovernance({ dataset: { human: "feedback" }, disabled: false });
    const w = h.writes()[0]!;
    expect(w.url).toBe("/api/execution/exec-1/feedback");
    expect(w.method).toBe("POST");
    expect(w.headers).toEqual({ "Content-Type": "application/json", "X-Aegis-Request": "1" });
    expect(JSON.parse(w.body!)).toEqual({ kind: "operator", comment: "  Looks right.  " });
    expect(h.hg.message).toEqual({ tone: "ok", text: "Feedback recorded." });
    expect(h.hg.comment).toBe("");
    // Every write is followed by a session re-read.
    expect(h.calls.at(-1)!.url).toBe("/api/operator-session");
  });

  it("evaluator decisions send only the projected target", async () => {
    const h = await connectedHarness();
    h.enqueue({ ok: true, status: 201, body: {} });
    await h.t.submitHumanGovernance({ dataset: { human: "reject", target: keyOf(target()) }, disabled: false });
    expect(JSON.parse(h.writes()[0]!.body!)).toEqual({ action: "reject", review_target: {
      target_artifact: { artifact_id: "artifact_1", artifact_digest: target().artifact.artifact_digest },
      target_snapshot: { snapshot_digest: target().snapshot.snapshot_digest } } });
    expect(h.hg.message.text).toBe("Evaluator rejection recorded.");
  });

  it("empty feedback is refused locally and nothing is sent", async () => {
    const h = await connectedHarness();
    h.element("human-comment").value = "   ";
    await h.t.submitHumanGovernance({ dataset: { human: "feedback" }, disabled: false });
    expect(h.writes()).toHaveLength(0);
    expect(h.hg.message.text).toBe("Write feedback before submitting.");
  });

  it.each(["missing", "expired"])("OI-05 a stale control sends nothing while identity is %s", async (state) => {
    const h = harness();
    h.app.runId = "exec-1"; h.app.governance = governance();
    h.session.current = { ok: true, status: 200, body: { state } };
    await h.t.loadOperatorSession();
    h.element("human-comment").value = "hello";
    for (const human of ["feedback", "accept", "reject", "owner-signoff"])
      await h.t.submitHumanGovernance({ dataset: { human, target: keyOf(target()) }, disabled: false });
    expect(h.writes()).toHaveLength(0);
  });

  it("OI-06 expiry during a write switches to reconnect, keeps the draft, and does not replay it", async () => {
    const h = await connectedHarness();
    h.element("human-comment").value = "keep me";
    h.enqueue({ ok: false, status: 401, body: { error: "operator_session_expired" } });
    h.session.current = { ok: true, status: 200, body: { state: "expired" } };
    await h.t.submitHumanGovernance({ dataset: { human: "feedback" }, disabled: false });
    expect(h.app.operator.state).toBe("expired");
    expect(h.hg.comment).toBe("keep me");
    expect(h.hg.message.text).toBe("Your operator connection expired. Connect again to continue.");
    expect(h.t.humanGovernancePanel()).toContain("Reconnect identity");

    // Reconnecting shows the draft again but submits nothing on its own.
    h.enqueue({ ok: true, status: 200, body: connectedBody(true) });
    h.t.openOperatorDialog("hg-connect");
    h.element("op-credential").value = CREDENTIAL;
    await h.t.connectOperatorIdentity(h.element("op-credential"));
    const writes = h.writes().map(w => w.url);
    expect(writes).toEqual(["/api/execution/exec-1/feedback", "/api/operator-session"]);
    expect(h.t.humanGovernancePanel()).toContain("keep me");
  });

  it("missing identity on a write switches to the connect state", async () => {
    const h = await connectedHarness();
    h.element("human-comment").value = "x";
    h.enqueue({ ok: false, status: 401, body: { error: "operator_identity_required" } });
    h.session.current = { ok: true, status: 200, body: { state: "missing" } };
    await h.t.submitHumanGovernance({ dataset: { human: "feedback" }, disabled: false });
    expect(h.t.humanGovernancePanel()).toContain("Operator identity required");
  });

  it("an audit refusal latches the run closed even if the projection has not caught up", async () => {
    const h = await connectedHarness();
    h.element("human-comment").value = "x";
    h.enqueue({ ok: false, status: 409, body: { error: "audit_integrity_failed" } });
    await h.t.submitHumanGovernance({ dataset: { human: "feedback" }, disabled: false });
    expect(h.app.governance.auditIntegrity).toBe("verified");
    expect(h.t.humanGovernanceState(h.app.governance)).toBe("audit_invalid");
    expect(h.t.humanGovernancePanel()).not.toContain("<textarea");
    // The latch is per run: another run starts clean.
    h.t.switchProject("other", false);
    expect(h.hg.integrity).toBeNull();
  });

  it("redacts unknown refusals: generic copy, identifier-only code, never server text or a credential", async () => {
    const h = await connectedHarness();
    h.element("human-comment").value = "x";
    h.enqueue({ ok: false, status: 500, body: { error: CREDENTIAL, message: `leaked ${CREDENTIAL}`, stack: "Error at x" } });
    await h.t.submitHumanGovernance({ dataset: { human: "feedback" }, disabled: false });
    expect(h.hg.message.text).toBe("The governance action could not be recorded.");
    expect(h.hg.message.code).toBe("HTTP 500");
    const html = h.t.humanGovernancePanel();
    expect(html).not.toContain(CREDENTIAL);
    expect(html).not.toContain("leaked");
    expect(html).not.toContain("Error at x");

    h.element("human-comment").value = "x";
    h.enqueue({ ok: false, status: 422, body: { error: "SOMETHING_NEW" } });
    await h.t.submitHumanGovernance({ dataset: { human: "feedback" }, disabled: false });
    expect(h.hg.message.code).toBe("SOMETHING_NEW");
    expect(h.t.safeErrorCode("op_" + "a".repeat(20))).toBeNull();
    expect(h.t.safeErrorCode("<b>x</b>")).toBeNull();
  });

  it.each([
    ["principal_registry_busy", "Operator identity is temporarily busy. Try again."],
    ["identity_authority_unavailable", "Operator identity is unavailable. Check the local Aegis configuration."],
    ["ACCEPTANCE_TARGET_STALE", "The reviewed evidence changed. Review the latest evidence and try again."],
    ["audit_integrity_failed", "The audit chain could not be verified. Governance actions are disabled."],
  ])("maps %s to the charter copy", async (code, copy) => {
    const h = await connectedHarness();
    h.enqueue({ ok: false, status: 409, body: { error: code } });
    await h.t.submitHumanGovernance({ dataset: { human: "accept", target: keyOf(target()) }, disabled: false });
    expect(h.hg.message.text).toBe(copy);
    expect(h.hg.message.code).toBeNull();
  });
});

describe("OI-01 / OI-02 / OI-07 connect and disconnect presentation", () => {
  it("builds the dialog on open, reads the credential once and clears it before the request resolves", async () => {
    const h = harness();
    h.t.openOperatorDialog("op-chip");
    const root = h.element("operator-dialog-root");
    expect(root.innerHTML).toContain('type="password"');
    expect(root.innerHTML).toContain("Connect operator identity");
    expect(root.innerHTML).toContain("Use the operator credential provided by your Aegis administrator.");
    expect(h.element("op-dialog").open).toBe(true);
    expect(h.focused()).toBe("op-credential");

    const field = h.element("op-credential");
    field.value = `  ${CREDENTIAL}\n`;
    h.enqueue({ ok: true, status: 200, body: connectedBody(false, { credential_id: "cred-9" }) });
    const pending = h.t.connectOperatorIdentity(field);
    expect(field.value).toBe(""); // cleared synchronously, before the network answers
    await pending;

    const w = h.writes()[0]!;
    expect(w.url).toBe("/api/operator-session");
    expect(w.method).toBe("POST");
    expect(w.headers).toEqual({ "Content-Type": "application/json", "X-Aegis-Request": "1" });
    expect(JSON.parse(w.body!)).toEqual({ credential: CREDENTIAL });
    expect(w.url).not.toContain(CREDENTIAL);

    expect(h.app.operator.state).toBe("connected");
    expect(h.t.operatorDialog.open).toBe(false);
    expect(root.innerHTML).toBe("");
    expect(h.toasts).toEqual(["Connected as Mira Chen."]);
    // The credential is not retained anywhere the page keeps state.
    expect(JSON.stringify({ app: h.app, hg: { ...h.hg, open: [...h.hg.open] }, dlg: h.t.operatorDialog })).not.toContain(CREDENTIAL);
    expect(JSON.stringify(h.app)).not.toContain("cred-9");
  });

  it.each([
    ["", "Enter your operator credential."],
    ["not-a-credential", "That operator credential could not be verified."],
    ["op_" + "A".repeat(64), "That operator credential could not be verified."],
  ])("refuses %j locally without transmitting it", async (value, copy) => {
    const h = harness();
    h.t.openOperatorDialog("op-chip");
    const field = h.element("op-credential");
    field.value = value;
    await h.t.connectOperatorIdentity(field);
    expect(h.writes()).toHaveLength(0);
    expect(field.value).toBe("");
    expect(h.element("op-dlg-err").textContent).toBe(copy);
    expect(h.element("op-dlg-err").hidden).toBe(false);
    expect(field.attrs["aria-invalid"]).toBe("true");
  });

  it.each([
    [401, "invalid_operator_credential", "That operator credential could not be verified."],
    [409, "principal_registry_busy", "Operator identity is temporarily busy. Try again."],
    [503, "identity_authority_unavailable", "Operator identity is unavailable. Check the local Aegis configuration."],
    [503, "operator_session_capacity", "No additional operator connections can be opened in this Dashboard process."],
    [500, CREDENTIAL, "Operator identity could not be connected. Try again."],
  ])("a %i %s refusal keeps the dialog open with one message and never echoes the credential", async (status, error, copy) => {
    const h = harness();
    h.t.openOperatorDialog("op-chip");
    const field = h.element("op-credential");
    field.value = CREDENTIAL;
    h.enqueue({ ok: false, status, body: { error, message: CREDENTIAL } });
    await h.t.connectOperatorIdentity(field);
    expect(h.element("op-dlg-err").textContent).toBe(copy);
    expect(field.value).toBe("");
    expect(h.t.operatorDialog.open).toBe(true);
    expect(h.app.operator.state).not.toBe("connected");
    expect(h.element("op-dlg-err").textContent).not.toContain(CREDENTIAL);
  });

  it("cancel and navigation clear the field and destroy the dialog", () => {
    const h = harness();
    h.t.openOperatorDialog("op-chip");
    h.element("op-credential").value = CREDENTIAL;
    h.t.closeOperatorDialog();
    expect(h.element("op-credential").value).toBe("");
    expect(h.element("operator-dialog-root").innerHTML).toBe("");
    expect(h.focused()).toBe("op-chip");
    expect(SCRIPT).toMatch(/function applyRoute\(\)\{[\s\S]*?closeOperatorDialog\(\);/);
    expect(SCRIPT).toContain("window.addEventListener('pagehide',()=>closeOperatorDialog());");
  });

  it("disconnect deletes the session, clears the draft and identity, and says so once", async () => {
    const h = await connectedHarness();
    h.app.route = { name: "run", id: "exec-1" };
    h.hg.comment = "unsent";
    h.app.operatorMenu = true;
    h.enqueue({ ok: true, status: 204 });
    await h.t.disconnectOperatorIdentity();
    const w = h.writes()[0]!;
    expect(w).toMatchObject({ url: "/api/operator-session", method: "DELETE", body: undefined });
    expect(w.headers["X-Aegis-Request"]).toBe("1");
    expect(h.app.operator).toEqual({ state: "missing", principal: null, ownerEligible: false, expiresAt: null });
    expect(h.hg.comment).toBe("");
    expect(h.app.operatorMenu).toBe(false);
    expect(h.hg.message).toEqual({ tone: "ok", text: "Disconnected from this Dashboard." });
    expect(h.toasts).toEqual([]);
    expect(h.t.humanGovernancePanel()).toContain("Operator identity required");
  });

  it("a failed disconnect does not pretend to be disconnected", async () => {
    const h = await connectedHarness();
    h.enqueue({ ok: false, status: 403, body: { error: "forbidden_cross_origin" } });
    await h.t.disconnectOperatorIdentity();
    expect(h.toasts).toEqual(["Operator identity could not be disconnected. Try again."]);
    expect(h.app.operator.state).toBe("connected"); // re-read from the server
  });

  it("DELETE is refused for any path but the operator session", async () => {
    const h = harness();
    const r = await h.t.deleteMutation("/api/run/run-1");
    expect(r).toEqual({ ok: false, status: 403, body: { error: "mutation_not_allowed" } });
    expect(h.calls).toHaveLength(0);
  });
});

describe("Dashboard-level operator indicator (charter §6.2)", () => {
  it("shows ✓ display name; the stable id only inside Identity details", async () => {
    const h = await connectedHarness(true);
    let chip = h.t.operatorIndicator();
    expect(chip).toContain("Mira Chen");
    expect(chip).toContain("✓");
    expect(chip).not.toContain(PRINCIPAL_ID);
    expect(chip).toContain('aria-expanded="false"');

    await h.t.operatorAction({ dataset: { op: "menu" }, getBoundingClientRect: () => ({ left: 16, bottom: 90 }) });
    chip = h.t.operatorIndicator();
    expect(buttons(chip)).toEqual(["✓Mira Chen", "Identity details", "Disconnect"]);
    expect(chip).toContain("Owner of this project");
    expect(chip).not.toContain(PRINCIPAL_ID);

    await h.t.operatorAction({ dataset: { op: "details" } });
    chip = h.t.operatorIndicator();
    expect(chip).toContain(PRINCIPAL_ID);
    expect(chip).toContain("Connection expires");
    expect(chip).toContain("Disconnecting does not revoke your credential.");
    const text = chip.replace(/<[^>]+>/g, " ");
    expect(text).not.toMatch(/credential_id|digest|grant|registry|role|op_[0-9a-f]/i);
  });

  it.each([
    [{ state: "missing" }, "Connect identity"],
    [{ state: "expired" }, "Reconnect identity"],
  ])("offers the connection dialog when %j", async (body, label) => {
    const h = harness();
    h.session.current = { ok: true, status: 200, body };
    await h.t.loadOperatorSession();
    expect(buttons(h.t.operatorIndicator())).toEqual([label]);
    await h.t.operatorAction({ dataset: { op: "connect" } });
    expect(h.t.operatorDialog.open).toBe(true);
  });

  it("before the first read it claims nothing", () => {
    const h = harness();
    const chip = h.t.operatorIndicator();
    expect(chip).toContain("Checking identity…");
    expect(buttons(chip)).toEqual([]);
  });
});
