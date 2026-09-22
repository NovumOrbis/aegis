import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AuditLog } from "./audit-log.js";
import { resolveProject, __resetAegisRootForTests, type ProjectContext } from "./project-context.js";
import { administerPrincipal, governanceProjectBinding, withAuthenticatedPrincipal } from "./operator-principal.js";
import { currentAssertion, FEEDBACK_EVENT, SIGNOFF_EVENT, recordHumanEvidence, projectHumanEvidence } from "./human-governance.js";
import { projectGovernanceView } from "./governance-view.js";
import { recordAcceptance } from "./acceptance-record.js";

let root: string, ctx: ProjectContext, registry: string, credential: string, principal: string, log: AuditLog;
const execution = "exec_g7_human";
const oldRoot=process.env.AEGIS_ROOT, oldSecret=process.env.AEGIS_HMAC_SECRET;
beforeEach(() => {
  root=mkdtempSync(join(tmpdir(),"g7-human-")); process.env.AEGIS_ROOT=root; process.env.AEGIS_HMAC_SECRET="g7-human-test-secret"; __resetAegisRootForTests();
  ctx=resolveProject(); registry=join(root,"operator-principals.json"); log=new AuditLog(ctx.auditLogPath);
  log.append("PLAN_CREATED",execution,{nodes:["n1"]});
  log.append("NODE_COMPLETED",execution,{node_id:"n1",output_path:"out.txt",output_sha256:"a".repeat(64),output_bytes:1});
  log.append("AUDIT_PASS",execution,{node_id:"n1",audit_layer:"llm_judge",required_layers:["llm_judge"],verification_state:"VERIFIED",reason_code:"verified_pass"});
  log.append("EXECUTION_COMPLETED",execution,{});
  const made=administerPrincipal({action:"create",display_name:"Operator <A>"},registry); credential=made.credential!; principal=made.principal_id;
});
afterEach(()=>{vi.restoreAllMocks();rmSync(root,{recursive:true,force:true});if(oldRoot===undefined)delete process.env.AEGIS_ROOT;else process.env.AEGIS_ROOT=oldRoot;if(oldSecret===undefined)delete process.env.AEGIS_HMAC_SECRET;else process.env.AEGIS_HMAC_SECRET=oldSecret;__resetAegisRootForTests();});
const grant=()=>administerPrincipal({action:"grant",principal_id:principal,project:governanceProjectBinding(ctx)},registry);
const signInput=()=>({kind:"owner_acknowledgement",comment:"Reviewed exact output",review_target:currentAssertion(log.read(),execution)});
const write=(input: unknown, token: unknown=credential)=>recordHumanEvidence(ctx,execution,token,input,registry);
const feedback=()=>write({kind:"operator",comment:"Useful output"});
const auth=(token: unknown)=>withAuthenticatedPrincipal(token,governanceProjectBinding(ctx),false,p=>p,registry);
const bytes=()=>readFileSync(ctx.auditLogPath,"utf8");
const project=()=>projectHumanEvidence(log.read(),execution,governanceProjectBinding(ctx));

describe("G7 principal and owner admission",()=>{
  it("resolves exact stable identity; rotation invalidates old credential without changing identity",()=>{
    expect(auth(credential).principal_id).toBe(principal);
    const rotated=administerPrincipal({action:"rotate",principal_id:principal},registry);
    expect(rotated.principal_id).toBe(principal);expect(auth(rotated.credential).principal_id).toBe(principal);expect(()=>auth(credential)).toThrow("PRINCIPAL_AUTH_REQUIRED");
    administerPrincipal({action:"revoke",principal_id:principal},registry);expect(()=>auth(rotated.credential)).toThrow("PRINCIPAL_AUTH_REQUIRED");
    expect(readFileSync(registry,"utf8")).not.toContain(credential);
  });
  it.each([undefined,"shared-dashboard-token","op_"+"0".repeat(64)])("rejects invalid/shared credential %s with no audit change",token=>{const before=bytes();expect(()=>write({kind:"pilot",comment:"x"},token===undefined?null:token)).toThrow("PRINCIPAL_AUTH_REQUIRED");expect(bytes()).toBe(before);});
  it.each(["principal_id","owner","role","project","execution_id","recorded_at","eligibility"])("rejects body spoof field %s",key=>{const before=bytes();expect(()=>write({kind:"operator",comment:"x",[key]:"forged"})).toThrow("INVALID_HUMAN_REQUEST");expect(bytes()).toBe(before);});
  it("denies non-owner, wrong-project owner, and revoked owner; preserves old valid records",()=>{
    const input=signInput();expect(()=>write(input)).toThrow("OWNER_INELIGIBLE");
    administerPrincipal({action:"grant",principal_id:principal,project:JSON.stringify(["/other","other","/other"])},registry);expect(()=>write(input)).toThrow("OWNER_INELIGIBLE");
    grant();const record=write(input);expect(record.principal.principal_id).toBe(principal);
    administerPrincipal({action:"ungrant",principal_id:principal,project:governanceProjectBinding(ctx)},registry);
    const before=bytes();expect(()=>write(input)).toThrow("OWNER_INELIGIBLE");expect(bytes()).toBe(before);expect(project().ownerAcknowledgements).toEqual([record]);
    administerPrincipal({action:"revoke",principal_id:principal},registry);expect(project().ownerAcknowledgements).toEqual([record]);
  });
  it.each(["missing","malformed","duplicate-credentials"])("fails closed for %s configuration",mode=>{
    grant();const input=signInput(), before=bytes();
    if(mode==='missing')rmSync(registry);else if(mode==='malformed')writeFileSync(registry,'{"version":1,"owners":true}');else { const state=JSON.parse(readFileSync(registry,'utf8'));state.credentials.push({...state.credentials[0],credential_id:state.principals[0].principal_id});writeFileSync(registry,JSON.stringify(state)); }
    expect(()=>write(input)).toThrow(/PRINCIPAL_CONFIG/);expect(bytes()).toBe(before);
  });
  it("serializes registry mutation with protected writes, so mid-append revocation cannot race",()=>{
    grant();const original=AuditLog.prototype.appendHumanEvidence;
    vi.spyOn(AuditLog.prototype,'appendHumanEvidence').mockImplementation(function(this: AuditLog,event,id,ticket){expect(()=>administerPrincipal({action:'revoke',principal_id:principal},registry)).toThrow('PRINCIPAL_CONFIG_BUSY');return original.call(this,event,id,ticket);});
    write(signInput());administerPrincipal({action:'revoke',principal_id:principal},registry);expect(()=>feedback()).toThrow('PRINCIPAL_AUTH_REQUIRED');
  });
});
describe("G7 immutable evidence / authority isolation",()=>{
  it("binds feedback, excludes credential material, and preserves all G1-G6 projections",()=>{
    const before=projectGovernanceView(ctx,execution);const assertion=currentAssertion(log.read(),execution);grant();
    const record=feedback();write(signInput());const after=projectGovernanceView(ctx,execution);
    expect(record.project).toBe(governanceProjectBinding(ctx));expect(record.execution_id).toBe(execution);expect(record.principal.principal_id).toBe(principal);expect(record.run_id).toBeNull();expect(record.kind).toBe('operator');
    expect(bytes()).not.toContain(credential);expect(bytes()).not.toContain('credential_id');
    expect({...after,humanEvidence:null}).toEqual({...before,humanEvidence:null});expect(currentAssertion(log.read(),execution)).toEqual(assertion);
    expect(project().integrity).toBe('valid');expect(project().authorityEffect).toBe('none');
  });
  it("does not manufacture identity/records for old runs",()=>{rmSync(registry);expect(project().feedback).toEqual([]);expect(project().ownerAcknowledgements).toEqual([]);expect(projectGovernanceView(ctx,execution).auditIntegrity).toBe('verified');});
  it.each([FEEDBACK_EVENT,SIGNOFF_EVENT])("blocks direct generic and forged dedicated append for %s",event=>{const before=bytes();expect(()=>log.append(event,execution,{})).toThrow('HUMAN_EVIDENCE_APPEND_BOUNDARY');expect(()=>log.appendGuarded(event,execution,{},()=>true)).toThrow('HUMAN_EVIDENCE_APPEND_BOUNDARY');expect(()=>log.appendHumanEvidence(event,execution,{})).toThrow('HUMAN_EVIDENCE_APPEND_BOUNDARY');expect(bytes()).toBe(before);});
  it("blocks stale target with exact no-write denial",()=>{grant();const input=signInput();log.append('NODE_COMPLETED',execution,{node_id:'n1',output_path:'out.txt',output_sha256:'b'.repeat(64),output_bytes:2});const before=bytes();expect(()=>write(input)).toThrow('OWNER_TARGET_STALE');expect(bytes()).toBe(before);});
  it("detects target change between review and append admission using verified in-lock history",()=>{
    grant();const input=signInput(), original=AuditLog.prototype.appendHumanEvidence;let afterRace='';
    vi.spyOn(AuditLog.prototype,'appendHumanEvidence').mockImplementation(function(this: AuditLog,event,id,ticket){log.append('NODE_COMPLETED',execution,{node_id:'n1',output_path:'out.txt',output_sha256:'c'.repeat(64),output_bytes:3});afterRace=bytes();return original.call(this,event,id,ticket);});
    expect(()=>write(input)).toThrow('OWNER_TARGET_STALE');expect(bytes()).toBe(afterRace);
  });
  it("rejects tampered HMAC and malformed replay evidence without interpreting it",()=>{
    feedback();const events=log.read();const last=events.at(-1)!;
    (last.human_evidence as Record<string,unknown>).comment='tampered';expect(projectHumanEvidence(events,execution,governanceProjectBinding(ctx)).integrity).toBe('invalid');
    writeFileSync(ctx.auditLogPath,bytes().replace('Useful output','Tampered output'));expect(()=>log.read()).toThrow();
  });
  it("rejects owner evidence replay poisoning, wrong project and target tampering",()=>{
    grant();write(signInput());for(const field of ['principal','eligibility','review_target','target_audit_seq','project','kind']){const events=log.read();(events.at(-1)!.human_evidence as Record<string,unknown>)[field]='forged';expect(projectHumanEvidence(events,execution,governanceProjectBinding(ctx)).integrity).toBe('invalid');}
    expect(projectHumanEvidence(log.read(),execution,'wrong-project').integrity).toBe('invalid');
  });
  it("does not rewrite evaluator rejection or elevate rejected target",()=>{
    recordAcceptance(log,{target_execution:execution,evaluation_kind:'outcome',evaluation_result:'rejected_by_evaluator'});const before=projectGovernanceView(ctx,execution);grant();feedback();write(signInput());const after=projectGovernanceView(ctx,execution);expect(after.acceptance).toEqual(before.acceptance);expect(after.controls).toEqual(before.controls);expect(()=>recordAcceptance(log,{target_execution:execution,evaluation_kind:'outcome',evaluation_result:'accepted_by_evaluator'})).toThrow();
  });
});

describe("G7 additional adversarial boundaries", () => {
  it.each(["world-readable", "symlink"])("rejects unsafe registry %s", mode => {
    if (mode === "world-readable") chmodSync(registry, 0o644);
    else { const copy = registry + ".copy"; writeFileSync(copy, readFileSync(registry), { mode: 0o600 }); rmSync(registry); symlinkSync(copy, registry); }
    const before = bytes(); expect(() => feedback()).toThrow("PRINCIPAL_CONFIG_INVALID"); expect(bytes()).toBe(before);
  });
  it("preserves unconfirmed cancellation and failed verification after both evidence writes", () => {
    log.append("AUDIT_FAIL", execution, { node_id: "n1", audit_layer: "llm_judge", required_layers: ["llm_judge"], verification_state: "UNVERIFIED", reason_code: "judge_rejected" });
    log.append("CANCELLATION_REQUESTED", execution, { source: "terminal", cancel_request_id: "cancel_g7", cancellation_contract: "aegis.cancellation.v1", settle_deadline_ms: 1900000000000, termination_scope: "direct_owned_children" });
    log.append("CANCELLATION_SETTLED", execution, { cancellation_contract: "aegis.cancellation.v1", termination_scope: "direct_owned_children", cancel_request_id: "cancel_g7", outcome: "unconfirmed", evidence: { reason: "timeout" } });
    const before = projectGovernanceView(ctx, execution); grant(); feedback(); write(signInput());
    const after = projectGovernanceView(ctx, execution);
    expect(after.state).toBe("cancellation_unconfirmed");
    expect(after.reviewTargets[0]!.snapshot.verification_state).toBe("UNVERIFIED");
    expect({ ...after, humanEvidence: null }).toEqual({ ...before, humanEvidence: null });
    expect(() => recordAcceptance(log, { target_execution: execution, evaluation_kind: "outcome", evaluation_result: "accepted_by_evaluator" })).toThrow();
  });
  it("makes no unlocked read authoritative and constructs owner evidence while the audit lock exists", () => {
    grant(); const input = signInput();
    // Spy on the existing critical-section snapshot reader, never replace its verified result.
    const prototype = AuditLog.prototype as unknown as { readVerifiedSnapshot: (...args: unknown[]) => unknown };
    const original = prototype.readVerifiedSnapshot;
    let observed = false;
    vi.spyOn(prototype, "readVerifiedSnapshot").mockImplementation(function(this: AuditLog, ...args) {
      observed = true;
      // The outer principal lock is still held through the authoritative audit read.
      expect(() => administerPrincipal({ action: "ungrant", principal_id: principal, project: governanceProjectBinding(ctx) }, registry)).toThrow("PRINCIPAL_CONFIG_BUSY");
      return original.apply(this, args);
    });
    write(input); expect(observed).toBe(true);
  });
});
