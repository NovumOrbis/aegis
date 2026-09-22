import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { runInNewContext } from "node:vm";

const HTML = readFileSync(new URL("../bin/dashboard.html", import.meta.url), "utf8");

type FakeResponse = { ok: boolean; status: number; body: unknown };

function dashboardHarness() {
  const scripts = [...HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  const source = scripts[1]?.[1];
  if (!source) throw new Error("dashboard application script was not found");

  const elements = new Map<string, Record<string, unknown>>();
  const element = (id: string): Record<string, unknown> => {
    const existing = elements.get(id);
    if (existing) return existing;
    const created: Record<string, unknown> = {
      id,
      innerHTML: "",
      textContent: "",
      classList: { add() {}, remove() {}, contains() { return false; } },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      setAttribute() {},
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
  const context: Record<string, unknown> = {
    console,
    document,
    location,
    navigator: { maxTouchPoints: 0 },
    window: {
      location,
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
    fetch: async (url: string, options?: Record<string, unknown>) => {
      calls.push({ url, options });
      const next = responses.shift() ?? { ok: true, status: 200, body: {} };
      return { ok: next.ok, status: next.status, json: async () => next.body };
    },
    requestAnimationFrame() { return 1; },
    cancelAnimationFrame() {},
    setTimeout,
    clearTimeout,
  };

  const application = source.replace(/\nboot\(\);\s*$/, "\n");
  runInNewContext(`${application}\nthis.__dashboardTest = { app, planGateBlock, viewRun, decisionColumn, decisionBar, requestApproval, cancelRun, governanceStatusBanner, mutationAllowed, mutationPath, humanGovernancePanel, submitHumanGovernance, setHumanInput: (credential,comment) => { document.getElementById("operator-credential").value=credential; document.getElementById("human-comment").value=comment; } };`, context);
  // Drive the same browser functions while replacing only network/render side
  // effects that are outside this unit.
  runInNewContext("render = () => {}; scheduleRender = () => {}; loadGovernance = async () => globalThis.__dashboardTest.app.governance;", context);

  return {
    app: (context.__dashboardTest as Record<string, any>).app,
    api: context.__dashboardTest as Record<string, any>,
    calls,
    enqueue(response: FakeResponse) { responses.push(response); },
  };
}

describe('G7 Dashboard controls',()=>{
  it('allows only the explicit G7 mutation routes',()=>{const h=dashboardHarness();for(const op of ['acceptance','principal','feedback','owner-signoff'])expect(h.api.mutationAllowed('/api/execution/exec-1/'+op)).toBe(true);for(const op of ['owner','release','verify','principal/admin'])expect(h.api.mutationAllowed('/api/execution/exec-1/'+op)).toBe(false);});
  it('renders exact target, mixed/untrusted semantics, sends only reviewed intent and handles stale refresh',async()=>{
    const h=dashboardHarness();h.app.runId='exec-1';h.app.legacy=true;
    h.app.governance={auditIntegrity:'verified',acceptance:{semantic:{status:'mixed'},conflicts:true,untrusted:true,records:[]},reviewTargets:[{artifact:{artifact_id:'artifact_1',artifact_digest:'a'.repeat(64),artifact_path:'out.txt'},snapshot:{snapshot_digest:'b'.repeat(64),verification_state:'VERIFIED',execution_state:'completed'}}],humanEvidence:{feedback:[],ownerAcknowledgements:[],integrity:'valid'}};
    const html=h.api.humanGovernancePanel();expect(html).toContain('mixed');expect(html).toContain('untrusted');expect(html).toContain('Verification: VERIFIED');expect(html).toContain('Accept as evaluator');expect(html).toContain('Reject as evaluator');
    const review=JSON.stringify({target_artifact:{artifact_id:'artifact_1',artifact_digest:'a'.repeat(64)},target_snapshot:{snapshot_digest:'b'.repeat(64)}});
    h.enqueue({ok:false,status:409,body:{error:'ACCEPTANCE_TARGET_STALE'}});
    await h.api.submitHumanGovernance({dataset:{human:'accept',review},disabled:false});expect(JSON.parse(h.calls[0]!.options!.body as string)).toEqual({action:'accept',review_target:JSON.parse(review)});expect(h.api.humanGovernancePanel()).toContain('Refresh and inspect');
    await h.api.submitHumanGovernance({dataset:{human:'refresh'},disabled:false});expect(h.api.humanGovernancePanel()).not.toContain('The reviewed evidence changed');
    h.enqueue({ok:true,status:201,body:{}});await h.api.submitHumanGovernance({dataset:{human:'reject',review},disabled:false});expect(JSON.parse(h.calls[1]!.options!.body as string).action).toBe('reject');
    h.api.setHumanInput('op_'+'c'.repeat(64),'operator comment');h.enqueue({ok:true,status:200,body:{principal:{principal_id:'stable-id',display_name:'<script>bad</script>'},ownerEligible:false}});
    await h.api.submitHumanGovernance({dataset:{human:'principal'},disabled:false});expect(h.api.humanGovernancePanel()).toContain('Not eligible');expect(h.api.humanGovernancePanel()).toContain('&lt;script&gt;');
    h.enqueue({ok:true,status:201,body:{}});await h.api.submitHumanGovernance({dataset:{human:'feedback',kind:'pilot'},disabled:false});expect(JSON.parse(h.calls[3]!.options!.body as string)).toEqual({kind:'pilot',comment:'operator comment'});
    h.api.setHumanInput('op_'+'c'.repeat(64),'owner comment');h.enqueue({ok:true,status:200,body:{principal:{principal_id:'stable-id',display_name:'Owner'},ownerEligible:true}});await h.api.submitHumanGovernance({dataset:{human:'principal'},disabled:false});
    h.enqueue({ok:true,status:201,body:{}});await h.api.submitHumanGovernance({dataset:{human:'owner-signoff',review},disabled:false});const body=JSON.parse(h.calls[5]!.options!.body as string);expect(body.kind).toBe('owner_acknowledgement');expect(body.review_target.target_execution).toBe('exec-1');expect(body).not.toHaveProperty('principal_id');
    await h.api.submitHumanGovernance({dataset:{human:'forget'},disabled:false});expect(h.api.humanGovernancePanel()).toContain('Authenticate for feedback');
  });
});
