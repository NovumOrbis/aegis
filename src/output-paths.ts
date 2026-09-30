/**
 * Physical output authority and execution-scoped containment (Security work C,
 * ADR-004 Rev 6 controls C1–C5, C13; threats T1–T5, T16, T17).
 *
 * ## The defect this closes (U044)
 *
 * The bridge derived a node's output path like this:
 *
 * ```
 * const base = resolve(this.outputDir);
 * const safe = resolve(base, `${nodeId}.txt`);
 * if (!safe.startsWith(base + "/")) throw ...
 * ```
 *
 * `resolve()` is a **lexical** operation: it normalizes `..` and makes a path
 * absolute, but it does **not** resolve symbolic links. So the check proves
 * only that the *string* sits under the *string* base. If the configured
 * output root — or any ancestor of it — is a symlink pointing elsewhere, the
 * lexical test passes and the physical write lands outside the intended tree.
 * The same holds for a symlinked leaf: the guard approves `…/outputs/n1.txt`
 * while the write follows the link to an arbitrary destination.
 *
 * Containment was also only ever checked at *path construction* time, never
 * revalidated immediately before the write, and the path carried no binding to
 * the execution that owned it, so one execution could write into another's
 * output directory.
 *
 * ## What replaces it
 *
 * Authority is established **before** it is accepted, from physical facts:
 *
 *  - **Anchor-to-domain-root chain integrity (C1, C2).** Inspection starts at
 *    the filesystem root — the trusted anchor — and walks every component down
 *    to and including the configured output root, capturing each component's
 *    identity with `lstat` (no-follow) and rejecting any unexpected symlink or
 *    reparse component. The mutable output root is never the start of
 *    inspection, because the root itself is what an ancestor substitution
 *    redirects.
 *  - **Captured root identity (C5).** The root's `dev`+`ino` are captured once
 *    per logical operation and held; a replacement root is never re-captured
 *    as fresh authority (C6).
 *  - **Physical descendant containment (C3).** Every component below the
 *    captured root is resolved physically and must remain inside that exact
 *    root, reachable through the validated parent chain.
 *  - **Execution binding (C4).** The root carries an exclusive-created marker
 *    naming its execution. Opening a scope for a different execution fails, so
 *    cross-execution output reuse is refused rather than silently shared.
 *  - **Revalidation at the mutation checkpoint (C13).** The root identity is
 *    re-observed immediately before each write; a contradiction fails closed
 *    before the mutation, not after.
 *
 * Per ADR-004 §5 none of this closes the residual race window between the last
 * check and the kernel's pathname resolution inside the syscall. It makes every
 * *detectable* contradiction fail closed. No claim beyond that is made here.
 */

import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  existsSync,
  openSync,
  closeSync,
  constants,
  fstatSync,
  writeSync,
  fsyncSync,
  readSync,
} from "fs";
import { basename, dirname, join, parse, resolve, sep } from "path";
import { atomicWriteFile } from "./atomic-file.js";
import { assertValidExecutionId, assertValidNodeId } from "./execution-id.js";
import {
  captureAlias,
  classifyAnchorSymlink,
  revalidateAlias,
  type CapturedAlias,
} from "./anchor-alias-policy.js";
import { requireFilesystemCapabilities } from "./platform-capability-enforcement.js";

/** Refusal to accept or exercise output authority. Always fail-closed. */
export class OutputAuthorityError extends Error {
  constructor(message: string, readonly code: OutputDenyCode, readonly path?: string) {
    super(message);
    this.name = "OutputAuthorityError";
  }
}

export type OutputDenyCode =
  | "symlink_component"
  | "escaped_root"
  | "root_unavailable"
  | "root_identity_changed"
  | "cross_execution"
  | "invalid_node_id"
  | "identity_unavailable"
  | "not_a_directory";

/**
 * One filesystem object's observable identity at a checkpoint (ADR-004 §3 def. 6).
 * `dev`/`ino` are read with `bigint: true` per the §7 capability matrix.
 */
export interface IdentitySnapshot {
  dev: bigint;
  ino: bigint;
  type: "file" | "dir" | "symlink" | "other";
  mode: number;
  uid: number;
  gid: number;
}

/**
 * Observe one path without following links (C2).
 *
 * A missing object returns null — that is a legitimate "not there yet" state.
 * Any other failure throws: inability to observe a required identity fails
 * closed rather than narrowing validation (C14).
 */
export function observeIdentity(path: string): IdentitySnapshot | null {
  try {
    const st = lstatSync(path, { bigint: true });
    const type = st.isSymbolicLink()
      ? "symlink"
      : st.isDirectory()
        ? "dir"
        : st.isFile()
          ? "file"
          : "other";
    if (st.ino === 0n) {
      throw new OutputAuthorityError(
        `cannot establish identity of ${path}: filesystem reports unusable inode 0`,
        "identity_unavailable",
        path
      );
    }
    return {
      dev: st.dev,
      ino: st.ino,
      type,
      mode: Number(st.mode) & 0o7777,
      uid: Number(st.uid),
      gid: Number(st.gid),
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw new OutputAuthorityError(
      `cannot observe identity of ${path}: ${code ?? String(err)}`,
      "identity_unavailable",
      path
    );
  }
}

/**
 * Two snapshots name the same filesystem object AND agree on every ownership
 * and permission observation that identity is required to carry.
 *
 * Device and inode alone are not the identity ADR-004 mandates. `IdentitySnapshot`
 * records mode, UID and GID precisely because they are observed and recorded at
 * every checkpoint — but this predicate discarded them, so changing the mode,
 * owner or group of an authority root, parent, leaf, cleanup target, audit
 * domain or persisted-state destination WITHOUT replacing the object left every
 * revalidation in the system reporting "same object" and authorizing the
 * operation. Every caller inherits the widened comparison.
 */
export function sameObject(a: IdentitySnapshot, b: IdentitySnapshot): boolean {
  // Defensive even for snapshots supplied by a caller: an inode of zero is
  // explicitly unusable under ADR-004 §7 and must never make (0,0) look equal.
  return a.ino !== 0n && b.ino !== 0n && a.dev === b.dev && a.ino === b.ino &&
    a.mode === b.mode && a.uid === b.uid && a.gid === b.gid;
}

/** Every path component from the filesystem root down to `path`, inclusive. */
export function anchorChainComponents(path: string): string[] {
  const abs = resolve(path);
  const { root } = parse(abs);
  const rest = abs.slice(root.length).split(sep).filter(Boolean);
  const out: string[] = [root];
  let cur = root;
  for (const part of rest) {
    cur = join(cur, part);
    out.push(cur);
  }
  return out;
}

export interface AnchorChainInspection {
  /** The configured root, as given (lexical). */
  configuredRoot: string;
  /** Where the configured root physically lands after alias resolution. */
  physicalRoot: string;
  /** Identity of each component of the LEXICAL chain, anchor first. */
  lexicalComponents: { path: string; identity: IdentitySnapshot }[];
  /** Identity of each component of the PHYSICAL chain, anchor first. */
  physicalComponents: { path: string; identity: IdentitySnapshot }[];
  /** Every expected platform alias traversed, with its full identity set. */
  aliases: CapturedAlias[];
  /** Identity of the physical root itself. */
  rootIdentity: IdentitySnapshot;
}

/**
 * Compare a RETAINED anchor-chain inspection against a fresh one, component by
 * component over both the lexical and the physical chain.
 *
 * Exported because retention is the point: a caller that re-inspects and then
 * validates only the root and its immediate parent will re-adopt a substituted
 * higher ancestor as authority. The captured value must be carried across the
 * boundary and compared, never recaptured.
 */
export function anchorChainContradiction(
  captured: AnchorChainInspection,
  current: AnchorChainInspection
): string | null {
  if (captured.physicalRoot !== current.physicalRoot ||
      !sameObject(captured.rootIdentity, current.rootIdentity)) return "domain root changed";
  for (const [label, before, now] of [
    ["lexical", captured.lexicalComponents, current.lexicalComponents],
    ["physical", captured.physicalComponents, current.physicalComponents],
  ] as const) {
    if (before.length !== now.length) return `${label} anchor chain length changed`;
    for (let index = 0; index < before.length; index++) {
      if (before[index]!.path !== now[index]!.path ||
          before[index]!.identity.type !== now[index]!.identity.type ||
          !sameObject(before[index]!.identity, now[index]!.identity)) {
        return `${label} anchor component changed: ${before[index]!.path}`;
      }
    }
  }
  return null;
}

/**
 * Inspect the complete chain from the trusted anchor through the configured
 * domain root (C1, C2, ADR-004 §6.3), over BOTH the lexical and the resolved
 * physical chain.
 *
 * A symlink in the anchor chain is accepted only when the
 * expected-anchor-alias policy names its exact lexical path and exact target
 * (`anchor-alias-policy.ts`). Everything else — an undeclared link, a declared
 * alias pointing somewhere unexpected, or any link at or below the domain root
 * — fails closed.
 *
 * Expected platform alias acceptance is NOT general symlink trust: the table
 * is closed and per-platform, nothing is learned at runtime, every accepted
 * alias has its link, target and parent identities captured for revalidation,
 * and every physical descendant below an alias is still inspected normally.
 */
export function inspectAnchorChain(configuredRoot: string): AnchorChainInspection {
  const abs = resolve(configuredRoot);

  const lexicalIdentity = observeIdentity(abs);
  if (lexicalIdentity === null) {
    throw new OutputAuthorityError(
      `refusing output authority: output root ${abs} does not exist`,
      "root_unavailable",
      abs
    );
  }
  // A symlink AT the domain root is prohibited outright — the alias policy
  // only ever applies strictly above it.
  if (lexicalIdentity.type === "symlink") {
    throw new OutputAuthorityError(
      `refusing output authority: domain root ${abs} is itself a symlink`,
      "symlink_component",
      abs
    );
  }

  // ── lexical chain, classifying every symlink component ───────────────────
  const lexicalComponents: { path: string; identity: IdentitySnapshot }[] = [];
  const aliases: CapturedAlias[] = [];

  for (const component of anchorChainComponents(abs)) {
    const identity = observeIdentity(component);
    if (identity === null) {
      throw new OutputAuthorityError(
        `refusing output authority: anchor component ${component} vanished during inspection`,
        "identity_unavailable",
        component
      );
    }
    if (identity.type === "symlink") {
      const verdict = classifyAnchorSymlink(component, abs);
      if (!verdict.accepted) {
        throw new OutputAuthorityError(
          `refusing output authority: ${verdict.reason}`,
          "symlink_component",
          component
        );
      }
      aliases.push(captureAlias(component, verdict.observedTarget));
    }
    lexicalComponents.push({ path: component, identity });
  }

  // ── physical chain ───────────────────────────────────────────────────────
  let physicalRoot: string;
  try {
    physicalRoot = realpathSync(abs);
  } catch (err) {
    throw new OutputAuthorityError(
      `refusing output authority: cannot resolve output root ${abs}: ` +
        `${(err as NodeJS.ErrnoException).code ?? String(err)}`,
      "root_unavailable",
      abs
    );
  }

  const physicalComponents: { path: string; identity: IdentitySnapshot }[] = [];
  for (const component of anchorChainComponents(physicalRoot)) {
    const identity = observeIdentity(component);
    if (identity === null) {
      throw new OutputAuthorityError(
        `refusing output authority: resolved ancestor ${component} vanished during inspection`,
        "identity_unavailable",
        component
      );
    }
    if (identity.type === "symlink") {
      // A realpath'd chain contains no links; observing one means the chain
      // changed under us mid-inspection — fail closed (C13).
      throw new OutputAuthorityError(
        `refusing output authority: resolved ancestor ${component} became a symlink mid-inspection`,
        "symlink_component",
        component
      );
    }
    physicalComponents.push({ path: component, identity });
  }

  const rootIdentity = physicalComponents[physicalComponents.length - 1]!.identity;
  if (rootIdentity.type !== "dir") {
    throw new OutputAuthorityError(
      `refusing output authority: output root ${physicalRoot} is not a directory (${rootIdentity.type})`,
      "not_a_directory",
      physicalRoot
    );
  }

  return { configuredRoot: abs, physicalRoot, lexicalComponents, physicalComponents, aliases, rootIdentity };
}

/**
 * Prove `leaf` is physically contained in the exact captured `root` (C3).
 *
 * Every component strictly below the root is inspected no-follow; a symlink at
 * any of them — including the leaf — is refused. Lexical containment is
 * checked too, but it is never sufficient on its own: that was the U044 defect.
 */
export function assertContained(root: string, leaf: string): void {
  const absRoot = resolve(root);
  const absLeaf = resolve(leaf);

  // Lexical gate first — cheap, and rejects the obvious `..` escapes (T4, T16).
  if (absLeaf !== absRoot && !absLeaf.startsWith(absRoot + sep)) {
    throw new OutputAuthorityError(
      `refusing output authority: ${absLeaf} is outside the output root ${absRoot}`,
      "escaped_root",
      absLeaf
    );
  }

  // Physical gate: no symlink may appear anywhere below the root, because a
  // link there redirects the write regardless of how the string looks.
  const below = absLeaf.slice(absRoot.length).split(sep).filter(Boolean);
  let cur = absRoot;
  for (const part of below) {
    cur = join(cur, part);
    const identity = observeIdentity(cur);
    if (identity === null) break; // not created yet; nothing below it exists
    if (identity.type === "symlink") {
      throw new OutputAuthorityError(
        `refusing output authority: ${cur} is a symlink inside the output root`,
        "symlink_component",
        cur
      );
    }
  }
}

/**
 * Node identifiers become filenames, so they must not carry path structure
 * (T16). Rejected before any path is built.
 */
export function assertSafeNodeId(nodeId: string): void {
  try {
    assertValidNodeId(nodeId, "output node id");
  } catch {
    throw new OutputAuthorityError(
      `refusing output authority: unsafe node id ${JSON.stringify(nodeId)}`,
      "invalid_node_id"
    );
  }
}

/**
 * The execution-scoped outputs directory: `<outputs-root>/<execution-id>`.
 *
 * This is the root an OutputScope is opened at. Because it embeds the
 * execution id, the scope's exclusivity marker is meaningful and two
 * executions never share an output tree (U044, decision 3).
 */
export function executionScopedOutputsDir(outputsRoot: string, executionId: string): string {
  assertValidExecutionId(executionId, "execution-scoped outputs dir");
  return join(resolve(outputsRoot), executionId);
}

/** Marker naming the execution that owns an output root (C4). */
export const EXECUTION_MARKER = ".aegis-execution";

export interface OutputReadHooks {
  /** Deterministic C19 seam between containment and the read observation. */
  afterContainment?: (path: string) => void;
  /**
   * Deterministic C19 seam between the read observation and the open, i.e.
   * exactly the window a pathname-based read leaves open. The existing
   * `afterContainment` seam fires BEFORE the observation and so cannot reach
   * this window at all.
   */
  beforeOpen?: (path: string) => void;
}

/** Create missing output-domain ancestors one component at a time. */
function ensureOutputDomain(path: string): void {
  const abs = resolve(path);
  const missing: string[] = [];
  let current = abs;
  while (!existsSync(current)) {
    missing.unshift(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  let parentInspection = inspectAnchorChain(current);
  for (const next of missing) {
    requireFilesystemCapabilities(parentInspection.physicalRoot, "output-domain-create", [
      "lstat_dev_ino", "o_excl", "symlink_detection", "ownership_permission",
    ]);
    const before = observeIdentity(parentInspection.physicalRoot);
    if (before === null || before.type !== "dir" || !sameObject(before, parentInspection.rootIdentity)) {
      throw new OutputAuthorityError(
        `refusing output authority: parent ${parentInspection.physicalRoot} changed before creating ${next}`,
        "root_identity_changed",
        parentInspection.physicalRoot
      );
    }
    try {
      mkdirSync(next, { recursive: false, mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    parentInspection = inspectAnchorChain(next);
  }
}

/**
 * An execution's validated output domain.
 *
 * The root's identity is captured once when the scope opens (C5) and
 * revalidated before each write (C13). A replacement root is never adopted as
 * fresh authority (C6) — revalidation fails closed instead.
 */
export class OutputScope {
  private markerIdentity: IdentitySnapshot | null = null;

  private constructor(
    /** The captured PHYSICAL domain root. */
    readonly root: string,
    readonly executionId: string,
    readonly rootIdentity: IdentitySnapshot,
    readonly parentIdentity: IdentitySnapshot,
    /** The root as configured, before resolution — re-resolved at each checkpoint. */
    readonly configuredRoot: string,
    /**
     * Expected platform aliases this root's anchor chain traverses, with their
     * link, target and parent identities captured. Revalidated at every
     * checkpoint so a retarget is a detected substitution (decision 1).
     */
    readonly capturedAliases: CapturedAlias[],
    readonly capturedAnchorChain: AnchorChainInspection,
    /** Shared output authority is not representable. */
    readonly exclusiveToExecution: true
  ) {}

  /**
   * Establish output authority for an execution.
   *
   * Order is load-bearing: the directory is created, the anchor chain is
   * inspected, the root identity is captured, and only then is the execution
   * marker checked or written. Authority is never accepted before containment
   * is established.
   */
  static open(
    configuredRoot: string,
    executionId: string,
    options: { exclusiveToExecution?: true } = {}
  ): OutputScope {
    if (typeof executionId !== "string" || executionId.length === 0) {
      throw new OutputAuthorityError("refusing output authority: empty execution id", "cross_execution");
    }
    assertValidExecutionId(executionId, "OutputScope.open");
    const abs = resolve(configuredRoot);
    if (basename(abs) !== executionId || (options as { exclusiveToExecution?: boolean }).exclusiveToExecution === false) {
      throw new OutputAuthorityError(
        `refusing output authority: only execution-scoped roots ending in ${executionId} are supported`,
        "cross_execution",
        abs
      );
    }

    let createdRoot = false;
    if (!existsSync(abs)) {
      const parent = dirname(abs);
      ensureOutputDomain(parent);
      const parentInspection = inspectAnchorChain(parent);
      requireFilesystemCapabilities(parentInspection.physicalRoot, "output-execution-root-create", [
        "lstat_dev_ino", "o_nofollow", "o_excl", "symlink_detection", "ownership_permission",
      ]);
      const parentNow = observeIdentity(parentInspection.physicalRoot);
      if (parentNow === null || !sameObject(parentNow, parentInspection.rootIdentity)) {
        throw new OutputAuthorityError(
          `refusing output authority: parent of ${abs} changed before creation`,
          "root_identity_changed",
          parent
        );
      }
      try {
        mkdirSync(abs, { recursive: false, mode: 0o700 });
        createdRoot = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        // A concurrent creator is foreign until its marker proves otherwise.
      }
    }

    const inspection = inspectAnchorChain(abs);
    const parentIdentity = observeIdentity(dirname(inspection.physicalRoot));
    if (parentIdentity === null || parentIdentity.type !== "dir") {
      throw new OutputAuthorityError(
        `refusing output authority: cannot bind parent generation of ${inspection.physicalRoot}`,
        "identity_unavailable",
        dirname(inspection.physicalRoot)
      );
    }
    requireFilesystemCapabilities(inspection.physicalRoot, "output-scope", [
      "lstat_dev_ino", "o_nofollow", "o_excl", "symlink_detection", "ownership_permission",
    ]);
    const afterProbe = inspectAnchorChain(abs);
    const probeContradiction = anchorChainContradiction(inspection, afterProbe);
    if (probeContradiction !== null) {
      throw new OutputAuthorityError(
        `refusing output authority: ${probeContradiction} during capability preflight`,
        "root_identity_changed",
        abs
      );
    }

    // The scope's root is the PHYSICAL root: every containment and identity
    // claim is made against where the configured root actually lands, not
    // against the string that was configured.
    const scope = new OutputScope(
      inspection.physicalRoot,
      executionId,
      inspection.rootIdentity,
      parentIdentity,
      abs,
      inspection.aliases,
      inspection,
      true
    );
    scope.bindExecution(createdRoot);
    return scope;
  }

  /**
   * Bind this root to one execution. A root already claimed by a different
   * execution is refused — cross-execution output reuse is not silently
   * shared (C4, T5).
   */
  private bindExecution(createdRoot: boolean): void {
    const markerPath = join(this.root, EXECUTION_MARKER);
    const identity = observeIdentity(markerPath);

    if (identity === null) {
      if (!createdRoot) {
        throw new OutputAuthorityError(
          `refusing output authority: existing root ${this.root} has no execution marker`,
          "cross_execution",
          this.root
        );
      }
      this.revalidate();
      const fd = openSync(markerPath, "wx", 0o600); // O_EXCL (C9)
      try {
        writeSync(fd, Buffer.from(this.executionId, "utf8"));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      const created = observeIdentity(markerPath);
      if (created === null || created.type !== "file") {
        throw new OutputAuthorityError("execution marker creation was not observable", "identity_unavailable", markerPath);
      }
      this.markerIdentity = created;
      this.revalidate();
      return;
    }
    if (createdRoot) {
      throw new OutputAuthorityError(
        `refusing output authority: execution marker appeared in newly created root ${this.root}`,
        "cross_execution",
        markerPath
      );
    }
    if (identity.type === "symlink") {
      throw new OutputAuthorityError(
        `refusing output authority: execution marker ${markerPath} is a symlink`,
        "symlink_component",
        markerPath
      );
    }
    if (identity.type !== "file" || typeof constants.O_NOFOLLOW !== "number") {
      throw new OutputAuthorityError(
        `refusing output authority: execution marker ${markerPath} is not a no-follow readable file`,
        "identity_unavailable",
        markerPath
      );
    }
    const fd = openSync(markerPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    let owner: string;
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (!opened.isFile() || opened.ino === 0n || opened.dev !== identity.dev || opened.ino !== identity.ino) {
        throw new OutputAuthorityError("execution marker changed while opening", "root_identity_changed", markerPath);
      }
      owner = readFileSync(fd, "utf8").trim();
    } finally {
      closeSync(fd);
    }
    if (owner !== this.executionId) {
      throw new OutputAuthorityError(
        `refusing output authority: output root ${this.root} belongs to execution ` +
          `${owner}, not ${this.executionId}`,
        "cross_execution",
        this.root
      );
    }
    this.markerIdentity = identity;
    this.revalidate();
  }

  /**
   * Re-observe the captured root at a mutation checkpoint (C13).
   *
   * A root that has been replaced — same path, different object — fails closed.
   * The replacement is never re-captured as the new authority (C6).
   */
  revalidate(): void {
    let chainNow: AnchorChainInspection;
    try {
      chainNow = inspectAnchorChain(this.configuredRoot);
    } catch (err) {
      throw new OutputAuthorityError(
        `output anchor chain cannot be revalidated: ${err instanceof Error ? err.message : String(err)}`,
        "root_identity_changed",
        this.configuredRoot
      );
    }
    const chainContradiction = anchorChainContradiction(this.capturedAnchorChain, chainNow);
    if (chainContradiction !== null) {
      throw new OutputAuthorityError(
        `output root was replaced mid-operation: ${chainContradiction}`,
        "root_identity_changed",
        this.configuredRoot
      );
    }
    // Every expected alias this root's chain traverses must still be the same
    // link, pointing at the same target, under the same parent. A retarget
    // between checkpoints is a substitution and fails closed (decision 1).
    for (const alias of this.capturedAliases) {
      const contradiction = revalidateAlias(alias);
      if (contradiction !== null) {
        throw new OutputAuthorityError(
          `output root authority revoked: ${contradiction}`,
          "root_identity_changed",
          alias.path
        );
      }
    }

    // Re-resolve the CONFIGURED root first. If an ancestor symlink was
    // re-pointed, the configured path now lands somewhere else and this
    // comparison catches the substitution before any mutation (C6, C13).
    let resolvedNow: string;
    try {
      resolvedNow = realpathSync(this.configuredRoot);
    } catch (err) {
      throw new OutputAuthorityError(
        `output root ${this.configuredRoot} can no longer be resolved: ` +
          `${(err as NodeJS.ErrnoException).code ?? String(err)}`,
        "root_unavailable",
        this.configuredRoot
      );
    }
    if (resolvedNow !== this.root) {
      throw new OutputAuthorityError(
        `output root ${this.configuredRoot} now resolves to ${resolvedNow}, ` +
          `not the captured root ${this.root}`,
        "root_identity_changed",
        this.configuredRoot
      );
    }

    const now = observeIdentity(this.root);
    if (now === null) {
      throw new OutputAuthorityError(
        `output root ${this.root} disappeared mid-operation`,
        "root_unavailable",
        this.root
      );
    }
    if (now.type === "symlink") {
      throw new OutputAuthorityError(
        `output root ${this.root} was replaced by a symlink`,
        "symlink_component",
        this.root
      );
    }
    if (!sameObject(now, this.rootIdentity)) {
      throw new OutputAuthorityError(
        `output root ${this.root} was replaced mid-operation ` +
          `(captured dev=${this.rootIdentity.dev} ino=${this.rootIdentity.ino}, ` +
          `observed dev=${now.dev} ino=${now.ino})`,
        "root_identity_changed",
        this.root
      );
    }
    const parentNow = observeIdentity(dirname(this.root));
    if (parentNow === null || parentNow.type !== "dir" || !sameObject(parentNow, this.parentIdentity)) {
      throw new OutputAuthorityError(
        `parent generation of output root ${this.root} changed mid-operation`,
        "root_identity_changed",
        dirname(this.root)
      );
    }
    if (this.markerIdentity !== null) {
      const markerPath = join(this.root, EXECUTION_MARKER);
      const markerNow = observeIdentity(markerPath);
      if (markerNow === null || markerNow.type !== "file" || !sameObject(markerNow, this.markerIdentity)) {
        throw new OutputAuthorityError(
          `execution marker for ${this.root} changed mid-operation`,
          "cross_execution",
          markerPath
        );
      }
      if (typeof constants.O_NOFOLLOW !== "number") {
        throw new OutputAuthorityError("O_NOFOLLOW unavailable for execution marker", "identity_unavailable", markerPath);
      }
      const fd = openSync(markerPath, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const opened = fstatSync(fd, { bigint: true });
        if (!opened.isFile() || opened.ino === 0n || opened.dev !== markerNow.dev || opened.ino !== markerNow.ino ||
            readFileSync(fd, "utf8").trim() !== this.executionId) {
          throw new OutputAuthorityError(
            `execution marker for ${this.root} no longer names ${this.executionId}`,
            "cross_execution",
            markerPath
          );
        }
      } finally {
        closeSync(fd);
      }
    }
  }

  /**
   * The execution-scoped directory one node's outputs live in:
   * `<outputs-root>/<execution-id>/<node-id>/`.
   *
   * All three levels are bound: the scope root IS the execution directory
   * (created and marked exclusive to this execution), and the node id is a
   * validated component beneath it. Two executions therefore cannot name the
   * same physical output object even when they share a node id — which was the
   * defect in the previous shared-root layout.
   */
  nodeDir(nodeId: string): string {
    assertSafeNodeId(nodeId);
    const dir = join(this.root, nodeId);
    assertContained(this.root, dir);
    return dir;
  }

  /**
   * The validated path a node's output occupies, expressed against the
   * CONFIGURED root.
   *
   * Validation happens on the physical path (`physicalLeafPath`), but the
   * returned string stays in the caller's terms: a consumer that built the
   * output directory as `<dir>/outputs/<exec>` expects
   * `<dir>/outputs/<exec>/n1/n1.txt` back, not the realpath'd equivalent. They
   * name the same object — the physical form is what every security check is
   * made against, the configured form is what the API speaks.
   */
  leafPath(nodeId: string): string {
    this.physicalLeafPath(nodeId); // validates; throws on any contradiction
    return join(this.configuredRoot, nodeId, `${nodeId}.txt`);
  }

  /** The validated physical path — what every containment check is made against. */
  physicalLeafPath(nodeId: string): string {
    const dir = this.nodeDir(nodeId);
    const leaf = join(dir, `${nodeId}.txt`);
    assertContained(this.root, leaf);
    return leaf;
  }

  /**
   * Write a node's output. Revalidates the captured root immediately before the
   * mutation (C13), then publishes atomically (C10).
   *
   * The write targets the physical path so it cannot re-traverse an ancestor
   * link between validation and mutation.
   */
  writeLeaf(nodeId: string, data: string): string {
    const physical = this.physicalLeafPath(nodeId);
    this.revalidate();                    // mutation checkpoint
    assertContained(this.root, physical); // re-prove containment after revalidation
    // The node directory is created privately and only ever inside the
    // already-validated execution root.
    const dir = dirname(physical);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: false, mode: 0o700 });
    assertContained(this.root, dir);
    // Publication requires a captured prior identity (C9): a node output is
    // replaced in place, so the object being superseded must be named rather
    // than whatever happens to be at the pathname.
    const before = observeIdentity(physical);
    atomicWriteFile(physical, data, 0o600, {
      priorState: before === null ? { kind: "absent" } : { kind: "replace", identity: before },
    });
    return join(this.configuredRoot, nodeId, `${nodeId}.txt`);
  }

  /**
   * Read a node's output, descriptor-bound and no-follow.
   *
   * The read previously observed identity on the pathname and then called
   * `readFileSync(physical)`, which RE-RESOLVES that pathname at open time: a
   * leaf replaced with a symlink between the two operations was followed, and
   * the external target read. Pathname re-resolution is not authoritative after
   * validation, so the open is O_NOFOLLOW, the descriptor is proven to be the
   * exact object that was observed, the bytes come from the descriptor, and the
   * identity is re-proven afterwards.
   */
  readLeaf(nodeId: string, hooks: OutputReadHooks = {}): string | null {
    const physical = this.physicalLeafPath(nodeId);
    hooks.afterContainment?.(physical);
    const identity = observeIdentity(physical);
    if (identity === null) return null;
    if (identity.type === "symlink") {
      throw new OutputAuthorityError(
        `refusing to read output through a symlink at ${physical}`,
        "symlink_component",
        physical
      );
    }
    if (identity.type !== "file") {
      throw new OutputAuthorityError(
        `refusing to read output from a ${identity.type} at ${physical}`,
        "identity_unavailable",
        physical
      );
    }
    if (typeof constants.O_NOFOLLOW !== "number" || constants.O_NOFOLLOW === 0) {
      throw new OutputAuthorityError(
        `O_NOFOLLOW is unavailable for the output read at ${physical}`,
        "identity_unavailable",
        physical
      );
    }
    hooks.beforeOpen?.(physical);
    let fd: number;
    try {
      fd = openSync(physical, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        throw new OutputAuthorityError(
          `output leaf ${physical} disappeared between observation and open`,
          "identity_unavailable",
          physical
        );
      }
      // ELOOP is the kernel refusing a symlink at the final component.
      throw new OutputAuthorityError(
        `refusing to open output leaf ${physical}: ${code ?? String(err)}`,
        "symlink_component",
        physical
      );
    }
    try {
      const opened = this.descriptorIdentity(fd, physical);
      if (opened.type !== "file" || !sameObject(opened, identity)) {
        throw new OutputAuthorityError(
          `output read opened a different object at ${physical}`,
          "root_identity_changed",
          physical
        );
      }
      const bytes = readFileSync(fd);
      const after = observeIdentity(physical);
      if (after === null || after.type !== "file" || !sameObject(after, opened)) {
        throw new OutputAuthorityError(
          `output leaf ${physical} changed during the read`,
          "root_identity_changed",
          physical
        );
      }
      return bytes.toString("utf8");
    } finally {
      closeSync(fd);
    }
  }

  /** Identity of an open descriptor — what the read is actually bound to. */
  private descriptorIdentity(fd: number, path: string): IdentitySnapshot {
    const st = fstatSync(fd, { bigint: true });
    if (st.ino === 0n) {
      throw new OutputAuthorityError(
        `output descriptor for ${path} reports unusable inode 0`,
        "identity_unavailable",
        path
      );
    }
    return {
      dev: st.dev,
      ino: st.ino,
      type: st.isSymbolicLink()
        ? "symlink"
        : st.isDirectory()
          ? "dir"
          : st.isFile()
            ? "file"
            : "other",
      mode: Number(st.mode) & 0o7777,
      uid: Number(st.uid),
      gid: Number(st.gid),
    };
  }

  // ── PA-8 captured artifact subject storage ──────────────────────────────
  //
  // `<outputs-root>/<execution-id>/<node-id>/artifacts/` holds one node's
  // captured subject: `NNNNNN.snapshot` files named by canonical manifest
  // index (never by repository source path) and a canonical `manifest.json`.
  // Everything is inside this execution's marked, revalidated root; nothing is
  // ever overwritten.

  /** The node's captured-subject directory (validated; may not exist yet). */
  artifactsDir(nodeId: string): string {
    const dir = join(this.nodeDir(nodeId), ARTIFACTS_DIR_NAME);
    assertContained(this.root, dir);
    return dir;
  }

  /**
   * Create the node's captured-subject directory EXCLUSIVELY. An existing
   * directory — a published capture, or a crash leftover with no
   * authenticated NODE_COMPLETED — is refused, never reused or overwritten.
   */
  createArtifactsDir(nodeId: string): void {
    const nodeDir = this.nodeDir(nodeId);
    this.revalidate();                       // mutation checkpoint
    assertContained(this.root, nodeDir);
    if (!existsSync(nodeDir)) mkdirSync(nodeDir, { recursive: false, mode: 0o700 });
    if (observeIdentity(nodeDir)?.type !== "dir") {
      throw new OutputAuthorityError(`node output directory ${nodeDir} is not a directory`, "not_a_directory", nodeDir);
    }
    const dir = this.artifactsDir(nodeId);
    mkdirSync(dir, { recursive: false, mode: 0o700 }); // EEXIST: never reuse a capture
    assertContained(this.root, dir);
    if (observeIdentity(dir)?.type !== "dir") {
      throw new OutputAuthorityError(`artifact capture directory ${dir} is not a directory`, "not_a_directory", dir);
    }
  }

  /** Publish one captured-subject file with O_CREAT|O_EXCL|O_NOFOLLOW (never overwrites). */
  publishArtifactFile(nodeId: string, name: string, data: Buffer): void {
    assertArtifactStorageName(name);
    const dir = this.artifactsDir(nodeId);
    this.revalidate();                       // mutation checkpoint
    assertContained(this.root, dir);
    if (observeIdentity(dir)?.type !== "dir") {
      throw new OutputAuthorityError(`artifact capture directory ${dir} is not a directory`, "not_a_directory", dir);
    }
    const path = join(dir, name);
    if (typeof constants.O_NOFOLLOW !== "number" || constants.O_NOFOLLOW === 0) {
      throw new OutputAuthorityError("O_NOFOLLOW unavailable for artifact capture storage", "identity_unavailable", path);
    }
    const fd = openSync(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      let offset = 0;
      while (offset < data.length) offset += writeSync(fd, data, offset, data.length - offset);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  /** Read one captured-subject file, no-follow and bounded (see readBoundedRegularFile). */
  readArtifactFile(nodeId: string, name: string, maxBytes: number): BoundedReadResult {
    assertArtifactStorageName(name);
    const dir = this.artifactsDir(nodeId);
    this.revalidate();
    const dirIdentity = observeIdentity(dir);
    if (dirIdentity === null) return { kind: "absent" };
    if (dirIdentity.type !== "dir") {
      throw new BoundedReadError(`artifact capture directory ${dir} is not a directory`, "not_regular", dir);
    }
    const result = readBoundedRegularFile(join(dir, name), maxBytes);
    const after = observeIdentity(dir);
    if (after === null || !sameObject(after, dirIdentity)) {
      throw new BoundedReadError(`artifact capture directory ${dir} changed during the read`, "changed", dir);
    }
    return result;
  }

  /** Node ids with an output present in this scope, symlinks excluded. */
  listNodeIds(): string[] {
    this.revalidate();
    return readdirSync(this.root)
      .filter(name => {
        const dir = join(this.root, name);
        if (observeIdentity(dir)?.type !== "dir") return false;
        return observeIdentity(join(dir, `${name}.txt`))?.type === "file";
      })
      .sort();
  }
}

// ─── PA-8 narrow bounded no-follow file read ────────────────────────────────

/** Name of the per-node captured-subject directory. */
export const ARTIFACTS_DIR_NAME = "artifacts";

const ARTIFACT_STORAGE_NAME = /^(?:[0-9]{6}\.snapshot|manifest\.json)$/;

function assertArtifactStorageName(name: string): void {
  if (!ARTIFACT_STORAGE_NAME.test(name)) {
    throw new OutputAuthorityError(
      `refusing artifact storage name ${JSON.stringify(name)}`,
      "escaped_root",
    );
  }
}

/** Why a bounded read refused: the caller maps these to its own reason codes. */
export type BoundedReadErrorCode = "symlink" | "not_regular" | "changed" | "io";

export class BoundedReadError extends Error {
  constructor(message: string, readonly code: BoundedReadErrorCode, readonly path: string) {
    super(message);
    this.name = "BoundedReadError";
  }
}

export type BoundedReadResult =
  | { kind: "absent" }
  | { kind: "ok"; bytes: Buffer; identity: IdentitySnapshot }
  | { kind: "too_large"; identity: IdentitySnapshot };

export interface BoundedReadHooks {
  /** Deterministic seam between the no-follow observation and the open. */
  beforeOpen?: (path: string) => void;
  /** Deterministic seam between the read and the post-read revalidation. */
  afterRead?: (path: string) => void;
}

function descriptorSnapshot(fd: number, path: string): { identity: IdentitySnapshot; stat: import("fs").BigIntStats } {
  const st = fstatSync(fd, { bigint: true });
  if (st.ino === 0n) {
    throw new BoundedReadError(`descriptor for ${path} reports unusable inode 0`, "io", path);
  }
  return {
    stat: st,
    identity: {
      dev: st.dev,
      ino: st.ino,
      type: st.isSymbolicLink() ? "symlink" : st.isDirectory() ? "dir" : st.isFile() ? "file" : "other",
      mode: Number(st.mode) & 0o7777,
      uid: Number(st.uid),
      gid: Number(st.gid),
    },
  };
}

/**
 * Read at most `maxBytes` raw bytes of one regular file without following a
 * symlink at the leaf (PA-8 narrow reader). The leaf is observed with lstat,
 * opened O_RDONLY|O_NOFOLLOW|O_NONBLOCK (a substituted FIFO cannot hang the
 * open), the descriptor is proven to be the observed object, and the size,
 * change times and pathname identity are re-proven after the read. Any
 * observable change fails closed. This is not a sandbox and does not defeat
 * every hostile same-user race; it makes detectable contradictions fail.
 */
export function readBoundedRegularFile(
  path: string,
  maxBytes: number,
  hooks: BoundedReadHooks = {},
): BoundedReadResult {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new BoundedReadError(`invalid read bound ${maxBytes}`, "io", path);
  }
  let observed: IdentitySnapshot | null;
  try {
    observed = observeIdentity(path);
  } catch (err) {
    throw new BoundedReadError(err instanceof Error ? err.message : String(err), "io", path);
  }
  if (observed === null) return { kind: "absent" };
  if (observed.type === "symlink") throw new BoundedReadError(`${path} is a symlink`, "symlink", path);
  if (observed.type !== "file") throw new BoundedReadError(`${path} is not a regular file`, "not_regular", path);
  if (typeof constants.O_NOFOLLOW !== "number" || constants.O_NOFOLLOW === 0) {
    throw new BoundedReadError("O_NOFOLLOW is unavailable", "io", path);
  }
  hooks.beforeOpen?.(path);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP" || code === "EMLINK" || code === "ENXIO") {
      throw new BoundedReadError(`${path} changed between observation and open (${code})`, "changed", path);
    }
    throw new BoundedReadError(`cannot open ${path}: ${code ?? String(err)}`, "io", path);
  }
  try {
    const before = descriptorSnapshot(fd, path);
    if (before.identity.type !== "file" || !before.stat.isFile()) {
      throw new BoundedReadError(`${path} opened a non-regular object`, "changed", path);
    }
    if (!sameObject(before.identity, observed)) {
      throw new BoundedReadError(`${path} opened a different object than was observed`, "changed", path);
    }
    const limit = maxBytes + 1;
    const buffer = Buffer.alloc(Math.min(limit, Math.max(0, Number(before.stat.size)) + 1));
    let total = 0;
    let chunk = buffer;
    for (;;) {
      if (total === chunk.length) {
        if (chunk.length >= limit) break;
        const grown = Buffer.alloc(Math.min(limit, Math.max(chunk.length * 2, 4096)));
        chunk.copy(grown, 0, 0, total);
        chunk = grown;
      }
      let n: number;
      try {
        n = readSync(fd, chunk, total, chunk.length - total, null);
      } catch (err) {
        throw new BoundedReadError(`cannot read ${path}: ${(err as NodeJS.ErrnoException).code ?? String(err)}`, "io", path);
      }
      if (n === 0) break;
      total += n;
    }
    hooks.afterRead?.(path);
    const after = descriptorSnapshot(fd, path);
    if (after.stat.size !== before.stat.size || after.stat.mtimeNs !== before.stat.mtimeNs ||
        after.stat.ctimeNs !== before.stat.ctimeNs || !sameObject(after.identity, before.identity)) {
      throw new BoundedReadError(`${path} changed during the read`, "changed", path);
    }
    let leafNow: IdentitySnapshot | null;
    try {
      leafNow = observeIdentity(path);
    } catch (err) {
      throw new BoundedReadError(err instanceof Error ? err.message : String(err), "io", path);
    }
    if (leafNow === null || leafNow.type !== "file" || !sameObject(leafNow, before.identity)) {
      throw new BoundedReadError(`${path} was replaced during the read`, "changed", path);
    }
    if (total > maxBytes) return { kind: "too_large", identity: before.identity };
    return { kind: "ok", bytes: Buffer.from(chunk.subarray(0, total)), identity: before.identity };
  } finally {
    closeSync(fd);
  }
}
