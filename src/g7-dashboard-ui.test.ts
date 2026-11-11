import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { runInNewContext } from "node:vm";

const HTML = readFileSync(new URL("../bin/dashboard.html", import.meta.url), "utf8");

type FakeResponse = { ok: boolean; status: number; body: unknown };

function dashboardHarness() {
  const scripts = [...HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  const source = scripts[0]?.[1];
  if (!source) throw new Error("dashboard application script was not found");

  const elements = new Map<string, Record<string, unknown>>();
  const element = (id: string): Record<string, unknown> => {
    const existing = elements.get(id);
    if (existing) return existing;
    const created: Record<string, unknown> = {
      id,
      innerHTML: "",
      textContent: "",
      value: "",
      classList: { add() {}, remove() {}, contains() { return false; } },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      setAttribute() {},
      addEventListener() {},
      focus() {},
    };
    elements.set(id, created);
    return created;
  };
  const document = {
    activeElement: null,
    documentElement: element("document-element"),
    addEventListener() {},
    getElementById(id: string) { return element(id); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  const location = { href: "http://127.0.0.1:4317/" };
  const calls: Array<{ url: string; options: Record<string, unknown> | undefined }> = [];
  const responses: FakeResponse[] = [];
  // The operator-session read answers from its own slot so background status
  // refreshes never consume a response queued for a governance write.
  const session: { current: FakeResponse } = { current: { ok: true, status: 200, body: { state: "missing" } } };
  const context: Record<string, unknown> = {
    console,
    document,
    location,
    navigator: { maxTouchPoints: 0 },
    window: {
      location,
      innerWidth: 1280,
      addEventListener() {},
      matchMedia() { return { matches: false }; },
    },
    URL,
    Date,
    Error,
    JSON,
    Map,
    Set,
    Object,
    Array,
    Math,
    Number,
    String,
    RegExp,
    Promise,
    encodeURIComponent,
    decodeURIComponent,
    isFinite,
    isNaN,
    queueMicrotask: (fn: () => void) => fn(),
    fetch: async (url: string, options?: Record<string, unknown>) => {
      calls.push({ url, options });
      const isSessionRead = new URL(url, location.href).pathname === "/api/operator-session" && !options?.method;
      const next = isSessionRead ? session.current : (responses.shift() ?? { ok: true, status: 200, body: {} });
      return { ok: next.ok, status: next.status, json: async () => next.body };
    },
    requestAnimationFrame() { return 1; },
    cancelAnimationFrame() {},
    setTimeout,
    clearTimeout,
  };

  const application = source.replace(/\nboot\(\);\s*$/, "\n");
  runInNewContext(`${application}\nthis.__dashboardTest = { app, hg, mutationAllowed, mutationPath, humanGovernancePanel, submitHumanGovernance, loadOperatorSession, disconnectOperatorIdentity, setHumanInput: (comment) => { document.getElementById("human-comment").value=comment; }, setOwnerNote: (note) => { document.getElementById("owner-note").value=note; } };`, context);
  // Drive the same browser functions while replacing only network/render side
  // effects that are outside this unit.
  runInNewContext("render = () => {}; scheduleRender = () => {}; toast = () => {}; loadGovernance = async () => globalThis.__dashboardTest.app.governance;", context);

  const api = context.__dashboardTest as Record<string, any>;
  return {
    app: api.app,
    hg: api.hg,
    api,
    calls,
    session,
    enqueue(response: FakeResponse) { responses.push(response); },
    writes() { return calls.filter(c => c.options?.method); },
  };
}

const connected = (ownerEligible: boolean, display_name = "Owner") => ({
  ok: true, status: 200,
  body: { state: "connected", principal: { principal_id: "stable-id", display_name }, ownerEligible, expiresAt: "2026-09-25T00:00:00.000Z" },
});

describe('G7 Dashboard controls',()=>{
  it('allows only the explicit G7 mutation routes and the operator-session route',()=>{
    const h=dashboardHarness();
    for(const op of ['acceptance','feedback','owner-signoff'])expect(h.api.mutationAllowed('/api/execution/exec-1/'+op)).toBe(true);
    expect(h.api.mutationAllowed('/api/operator-session')).toBe(true);
    // The retired per-run credential route and anything authority-shaped stay closed.
    for(const op of ['principal','owner','release','verify','principal/admin'])expect(h.api.mutationAllowed('/api/execution/exec-1/'+op)).toBe(false);
    for(const path of ['/api/operator-session/x','/api/operator-sessions','/api/principal'])expect(h.api.mutationAllowed(path)).toBe(false);
  });

  it('renders exact target, mixed/untrusted semantics, sends only reviewed intent and handles stale evidence',async()=>{
    const h=dashboardHarness();h.app.runId='exec-1';h.app.legacy=true;
    h.app.governance={auditIntegrity:'verified',acceptance:{semantic:{status:'mixed_evaluation'},conflicts:true,untrusted:true,records:[]},reviewTargets:[{artifact:{artifact_id:'artifact_1',artifact_digest:'a'.repeat(64),artifact_path:'out.txt'},snapshot:{snapshot_digest:'b'.repeat(64),verification_state:'VERIFIED',execution_state:'completed'}}],humanEvidence:{feedback:[],ownerAcknowledgements:[],integrity:'valid'}};

    // Dashboard access alone presents no governance action.
    await h.api.loadOperatorSession();
    let html=h.api.humanGovernancePanel();
    expect(html).toContain('Operator identity required');
    expect(html).not.toContain('Accept as evaluator');
    expect(html).not.toContain('id="human-comment"');
    expect(html).toContain('mixed_evaluation');expect(html).toContain('untrusted');expect(html).toContain('VERIFIED');

    // A connected operator sees the safe projection; its display name is escaped.
    h.session.current=connected(false,'<script>bad</script>');
    await h.api.loadOperatorSession();
    html=h.api.humanGovernancePanel();
    expect(html).toContain('&lt;script&gt;');expect(html).not.toContain('<script>bad');
    expect(html).not.toContain('stable-id');
    expect(html).toContain('Not available for this project');
    expect(html).toContain('Accept as evaluator');expect(html).toContain('Reject as evaluator');
    expect(html).not.toContain('Acknowledge as owner');

    const key=['artifact_1','a'.repeat(64),'b'.repeat(64)].join('|');
    const review={target_artifact:{artifact_id:'artifact_1',artifact_digest:'a'.repeat(64)},target_snapshot:{snapshot_digest:'b'.repeat(64)}};
    h.enqueue({ok:false,status:409,body:{error:'ACCEPTANCE_TARGET_STALE'}});
    await h.api.submitHumanGovernance({dataset:{human:'accept',target:key},disabled:false});
    expect(JSON.parse(h.writes()[0]!.options!.body as string)).toEqual({action:'accept',review_target:review});
    expect(h.api.humanGovernancePanel()).toContain('The reviewed evidence changed. Review the latest evidence and try again.');
    expect(h.writes()).toHaveLength(1); // never retried automatically

    h.enqueue({ok:true,status:201,body:{}});
    await h.api.submitHumanGovernance({dataset:{human:'reject',target:key},disabled:false});
    expect(JSON.parse(h.writes()[1]!.options!.body as string).action).toBe('reject');

    h.hg.kind='pilot';h.api.setHumanInput('operator comment');h.enqueue({ok:true,status:201,body:{}});
    await h.api.submitHumanGovernance({dataset:{human:'feedback'},disabled:false});
    expect(JSON.parse(h.writes()[2]!.options!.body as string)).toEqual({kind:'pilot',comment:'operator comment'});
    expect(h.api.humanGovernancePanel()).toContain('Feedback recorded.');

    // Owner acknowledgement is presented only for a currently eligible operator.
    h.session.current=connected(true);await h.api.loadOperatorSession();
    expect(h.api.humanGovernancePanel()).toContain('Ready to acknowledge');
    await h.api.submitHumanGovernance({dataset:{human:'arm-ack',target:key},disabled:false});
    h.api.setOwnerNote('owner comment');h.enqueue({ok:true,status:201,body:{}});
    await h.api.submitHumanGovernance({dataset:{human:'owner-signoff',target:key},disabled:false});
    const body=JSON.parse(h.writes()[3]!.options!.body as string);
    expect(body).toEqual({kind:'owner_acknowledgement',comment:'owner comment',review_target:{target_execution:'exec-1',artifact_id:'artifact_1',artifact_digest:'a'.repeat(64),snapshot_digest:'b'.repeat(64)}});
    expect(body).not.toHaveProperty('principal_id');

    // No governance write carries a credential header.
    for(const call of h.writes()) expect(JSON.stringify(call.options!.headers)).not.toMatch(/credential/i);

    // Disconnect uses the operator-session contract and returns to the required state.
    h.enqueue({ok:true,status:204,body:undefined});
    await h.api.disconnectOperatorIdentity();
    const disconnect=h.writes()[4]!;
    expect(disconnect.url).toBe('/api/operator-session');expect(disconnect.options!.method).toBe('DELETE');
    h.session.current={ok:true,status:200,body:{state:'missing'}};
    expect(h.api.humanGovernancePanel()).toContain('Operator identity required');
  });

  it('keeps an invalid audit fail-closed for a connected operator',async()=>{
    const h=dashboardHarness();h.app.runId='exec-1';
    h.session.current=connected(true);await h.api.loadOperatorSession();
    h.app.governance={auditIntegrity:'failed',state:'audit_integrity_failed',auditIntegrityCode:'audit_integrity_failed',acceptance:{records:[]},reviewTargets:[],humanEvidence:{feedback:[],ownerAcknowledgements:[],integrity:'invalid'}};
    const html=h.api.humanGovernancePanel();
    expect(html).toContain('Governance unavailable');
    expect(html).not.toMatch(/<textarea|<input|<select|Accept as evaluator|Acknowledge|Connect identity/);
    expect(html).not.toMatch(/<[^>]*\sdisabled[\s>=]/); // no disabled-in-place controls
    await h.api.submitHumanGovernance({dataset:{human:'feedback'},disabled:false});
    expect(h.writes()).toHaveLength(0);
  });
});
