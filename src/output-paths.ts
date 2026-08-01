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
  writeSync,
  fsyncSync,
} from "fs";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "path";
import { atomicWriteFile } from "./atomic-file.js";
import { assertValidExecutionId } from "./execution-id.js";
import {
  captureAlias,
  classifyAnchorSymlink,
  revalidateAlias,
  type CapturedAlias,
} from "./anchor-alias-policy.js";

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

/** Two snapshots name the same filesystem object. */
export function sameObject(a: IdentitySnapshot, b: IdentitySnapshot): boolean {
  return a.dev === b.dev && a.ino === b.ino;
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
  if (
    typeof nodeId !== "string" ||
    nodeId.length === 0 ||
    nodeId.length > 128 ||
    nodeId.includes("/") ||
    nodeId.includes("\\") ||
    nodeId.includes("\0") ||
    nodeId === "." ||
    nodeId === ".." ||
    isAbsolute(nodeId)
  ) {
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

/**
 * An execution's validated output domain.
 *
 * The root's identity is captured once when the scope opens (C5) and
 * revalidated before each write (C13). A replacement root is never adopted as
 * fresh authority (C6) — revalidation fails closed instead.
 */
export class OutputScope {
  private constructor(
    /** The captured PHYSICAL domain root. */
    readonly root: string,
    readonly executionId: string,
    readonly rootIdentity: IdentitySnapshot,
    readonly parentIdentity: IdentitySnapshot | null,
    /** The root as configured, before resolution — re-resolved at each checkpoint. */
    readonly configuredRoot: string,
    /**
     * Expected platform aliases this root's anchor chain traverses, with their
     * link, target and parent identities captured. Revalidated at every
     * checkpoint so a retarget is a detected substitution (decision 1).
     */
    readonly capturedAliases: CapturedAlias[],
    /**
     * Whether this root belongs to exactly one execution.
     *
     * When true, an execution marker is created exclusively and a scope opened
     * for a different execution is refused (C4, T5).
     *
     * When false — a project-level outputs directory shared by every execution
     * — the marker would be meaningless, because the root legitimately serves
     * many executions concurrently. Cross-execution artifact binding for a
     * shared root is enforced at the audit-evidence layer instead: a
     * deliverable is authoritative only when a NODE_COMPLETED event in THIS
     * execution's chain names it. See `deliverable-authority.ts`.
     *
     * KNOWN RESIDUAL: with a shared root, output filenames are keyed by node
     * id alone, so two concurrent executions that share a node id overwrite
     * each other's output file. That is a pre-existing layout property, not
     * something this scope introduces or claims to fix; closing it requires a
     * per-execution output layout, which is out of scope here.
     */
    readonly exclusiveToExecution: boolean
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
    options: { exclusiveToExecution?: boolean } = {}
  ): OutputScope {
    if (typeof executionId !== "string" || executionId.length === 0) {
      throw new OutputAuthorityError(
        "refusing output authority: empty execution id",
        "cross_execution"
      );
    }
    const abs = resolve(configuredRoot);

    // Create the domain root privately (0700 — hygiene per C11, explicitly not
    // a boundary against a same-UID actor).
    if (!existsSync(abs)) mkdirSync(abs, { recursive: true, mode: 0o700 });

    const inspection = inspectAnchorChain(abs);
    const parentIdentity = observeIdentity(dirname(inspection.physicalRoot));

    // The scope's root is the PHYSICAL root: every containment and identity
    // claim is made against where the configured root actually lands, not
    // against the string that was configured.
    // Is this root exclusive to one execution? The bridge's own default
    // (`.aegis/outputs/<execId>`) is; a shared project-level outputs directory
    // is not. Auto-detected from the root's own name unless stated explicitly,
    // so neither existing convention has to change its layout.
    const exclusive =
      options.exclusiveToExecution ?? basename(inspection.physicalRoot) === executionId;

    const scope = new OutputScope(
      inspection.physicalRoot,
      executionId,
      inspection.rootIdentity,
      parentIdentity,
      abs,
      inspection.aliases,
      exclusive
    );
    if (exclusive) scope.bindExecution();
    return scope;
  }

  /**
   * Bind this root to one execution. A root already claimed by a different
   * execution is refused — cross-execution output reuse is not silently
   * shared (C4, T5).
   */
  private bindExecution(): void {
    const markerPath = join(this.root, EXECUTION_MARKER);
    const identity = observeIdentity(markerPath);

    if (identity === null) {
      const fd = openSync(markerPath, "wx", 0o600); // O_EXCL (C9)
      try {
        writeSync(fd, Buffer.from(this.executionId, "utf8"));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      return;
    }
    if (identity.type === "symlink") {
      throw new OutputAuthorityError(
        `refusing output authority: execution marker ${markerPath} is a symlink`,
        "symlink_component",
        markerPath
      );
    }
    const owner = readFileSync(markerPath, "utf8").trim();
    if (owner !== this.executionId) {
      throw new OutputAuthorityError(
        `refusing output authority: output root ${this.root} belongs to execution ` +
          `${owner}, not ${this.executionId}`,
        "cross_execution",
        this.root
      );
    }
  }

  /**
   * Re-observe the captured root at a mutation checkpoint (C13).
   *
   * A root that has been replaced — same path, different object — fails closed.
   * The replacement is never re-captured as the new authority (C6).
   */
  revalidate(): void {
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
    atomicWriteFile(physical, data, 0o600);
    return join(this.configuredRoot, nodeId, `${nodeId}.txt`);
  }

  /** Read a node's output, refusing to read through a link. */
  readLeaf(nodeId: string): string | null {
    const physical = this.physicalLeafPath(nodeId);
    const identity = observeIdentity(physical);
    if (identity === null) return null;
    if (identity.type === "symlink") {
      throw new OutputAuthorityError(
        `refusing to read output through a symlink at ${physical}`,
        "symlink_component",
        physical
      );
    }
    return readFileSync(physical, "utf8");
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
