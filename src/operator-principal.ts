/** Local G7 identity. Metadata is never an authentication or eligibility input. */
import { createHash, randomBytes, randomUUID } from "crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { getAegisRoot, type ProjectContext } from "./project-context.js";

export interface OperatorPrincipal { principal_id: string; display_name: string }
export interface OwnerEligibility { project: string; principal_id: string; grant_id: string; granted_at: string; active: boolean }
interface Credential { credential_id: string; principal_id: string; digest: string; revoked: boolean }
interface Registry { version: 1; revision: number; principals: OperatorPrincipal[]; credentials: Credential[]; owners: OwnerEligibility[] }
export class PrincipalError extends Error {
  constructor(readonly code: string) { super(code); this.name = "PrincipalError"; }
}
export const principalRegistryPath = () => join(getAegisRoot(), "operator-principals.json");
export function governanceProjectBinding(ctx: ProjectContext): string {
  return JSON.stringify([ctx.projectIdentity.canonicalRoot, ctx.name, ctx.root]);
}
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const id = (value: unknown) => typeof value === "string" && /^[0-9a-f-]{36}$/.test(value);
function keys(value: unknown, expected: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join() === expected.sort().join();
}
function validate(value: unknown): Registry {
  const bad = () => { throw new PrincipalError("PRINCIPAL_CONFIG_INVALID"); };
  if (!keys(value, ["version", "revision", "principals", "credentials", "owners"]) || value.version !== 1 || !Number.isSafeInteger(value.revision) || (value.revision as number) < 1 || !Array.isArray(value.principals) || !Array.isArray(value.credentials) || !Array.isArray(value.owners)) return bad();
  const principals = new Set<string>(), credentials = new Set<string>(), digests = new Set<string>(), grants = new Set<string>();
  for (const p of value.principals) {
    if (!keys(p, ["principal_id", "display_name"]) || !id(p.principal_id) || typeof p.display_name !== "string" || !p.display_name.trim() || p.display_name.length > 160 || principals.has(p.principal_id as string)) return bad();
    principals.add(p.principal_id as string);
  }
  for (const c of value.credentials) {
    if (!keys(c, ["credential_id", "principal_id", "digest", "revoked"]) || !id(c.credential_id) || !principals.has(c.principal_id as string) || typeof c.digest !== "string" || !/^[0-9a-f]{64}$/.test(c.digest) || typeof c.revoked !== "boolean" || credentials.has(c.credential_id as string) || digests.has(c.digest)) return bad();
    credentials.add(c.credential_id as string); digests.add(c.digest);
  }
  for (const o of value.owners) {
    if (!keys(o, ["project", "principal_id", "grant_id", "granted_at", "active"]) || typeof o.project !== "string" || o.project.length > 8192 || !principals.has(o.principal_id as string) || !id(o.grant_id) || typeof o.granted_at !== "string" || !Number.isFinite(Date.parse(o.granted_at)) || typeof o.active !== "boolean" || grants.has(o.grant_id as string)) return bad();
    try { const b = JSON.parse(o.project); if (!Array.isArray(b) || b.length !== 3 || b.some(x => typeof x !== "string" || !x)) return bad(); } catch { return bad(); }
    grants.add(o.grant_id as string);
  }
  return value as unknown as Registry;
}
function readRegistry(path: string): Registry {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile() || (st.mode & 0o077) !== 0 || st.nlink !== 1 || (process.getuid && st.uid !== process.getuid()) || st.size > 1_000_000) throw new Error("unsafe registry");
    return validate(JSON.parse(readFileSync(fd, "utf8")));
  } catch (e) {
    if (e instanceof PrincipalError) throw e;
    throw new PrincipalError((e as NodeJS.ErrnoException).code === "ENOENT" ? "PRINCIPAL_CONFIG_MISSING" : "PRINCIPAL_CONFIG_INVALID");
  } finally { if (fd !== undefined) closeSync(fd); }
}
/** Lock order: registry, then audit. Provisioning and writes use the same lock.
 * No stale-lock stealing: an interrupted administrator requires explicit recovery. */
function locked<T>(path: string, fn: () => T): T {
  let fd: number;
  try { fd = openSync(`${path}.lock`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
  catch { throw new PrincipalError("PRINCIPAL_CONFIG_BUSY"); }
  try { return fn(); } finally { closeSync(fd); unlinkSync(`${path}.lock`); }
}
export function withAuthenticatedPrincipal<T>(credential: unknown, project: string, owner: boolean, fn: (principal: OperatorPrincipal, eligibility: OwnerEligibility | null, revision: number) => T, path = principalRegistryPath()): T {
  if (typeof credential !== "string" || !/^op_[0-9a-f]{64}$/.test(credential)) throw new PrincipalError("PRINCIPAL_AUTH_REQUIRED");
  return locked(path, () => {
    const registry = readRegistry(path);
    const found = registry.credentials.find(c => !c.revoked && c.digest === hash(credential));
    if (!found) throw new PrincipalError("PRINCIPAL_AUTH_REQUIRED");
    const principal = registry.principals.find(p => p.principal_id === found.principal_id)!;
    const eligibility = registry.owners.find(o => o.active && o.project === project && o.principal_id === principal.principal_id) ?? null;
    if (owner && !eligibility) throw new PrincipalError("OWNER_INELIGIBLE");
    return fn({ ...principal }, eligibility && { ...eligibility }, registry.revision);
  });
}
export type PrincipalAdminCommand =
  | { action: "create"; display_name: string }
  | { action: "rotate"; principal_id: string }
  | { action: "revoke"; principal_id: string }
  | { action: "grant" | "ungrant"; principal_id: string; project: string };
/** Local administrative API, deliberately absent from Dashboard routes. */
export function administerPrincipal(command: PrincipalAdminCommand, path = principalRegistryPath()): { principal_id: string; credential?: string } {
  return locked(path, () => {
    let r: Registry;
    try { r = readRegistry(path); } catch (e) {
      if (!(e instanceof PrincipalError) || e.code !== "PRINCIPAL_CONFIG_MISSING" || command.action !== "create") throw e;
      r = { version: 1, revision: 1, principals: [], credentials: [], owners: [] };
    }
    const principalId = command.action === "create" ? randomUUID() : command.principal_id;
    if (command.action === "create") r.principals.push({ principal_id: principalId, display_name: command.display_name });
    else if (!r.principals.some(p => p.principal_id === principalId)) throw new PrincipalError("PRINCIPAL_NOT_FOUND");
    let credential: string | undefined;
    if (["rotate", "revoke"].includes(command.action)) for (const c of r.credentials) if (c.principal_id === principalId) c.revoked = true;
    if (command.action === "create" || command.action === "rotate") {
      credential = `op_${randomBytes(32).toString("hex")}`;
      r.credentials.push({ credential_id: randomUUID(), principal_id: principalId, digest: hash(credential), revoked: false });
    }
    if (command.action === "grant" || command.action === "ungrant") {
      for (const o of r.owners) if (o.project === command.project && o.principal_id === principalId) o.active = false;
      if (command.action === "grant") r.owners.push({ project: command.project, principal_id: principalId, grant_id: randomUUID(), granted_at: new Date().toISOString(), active: true });
    }
    r.revision += 1; validate(r);
    const tmp = `${path}.${randomUUID()}.tmp`;
    try { writeFileSync(tmp, JSON.stringify(r), { mode: 0o600, flag: "wx" }); renameSync(tmp, path); }
    finally { try { unlinkSync(tmp); } catch { /* renamed or not created */ } }
    return { principal_id: principalId, ...(credential ? { credential } : {}) };
  });
}
