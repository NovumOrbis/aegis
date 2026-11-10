/**
 * Per-call options a host passes through the registry to an adapter (V1 Slice 2).
 *
 * Both are host-owned: the registry is the only place that checks a
 * `DelegationSurface` is legitimate for the authority it accompanies, and an
 * adapter does nothing with a surface except expose exactly that one MCP tool.
 */
import { DELEGATION_SERVER_NAME, DELEGATION_TOOL_NAME } from "./delegation-grant.js";

/** The single MCP server/tool a delegating parent is given, nothing else. */
export interface DelegationSurface {
  readonly serverName: typeof DELEGATION_SERVER_NAME;
  readonly toolName: typeof DELEGATION_TOOL_NAME;
  /** The parent invocation this surface was minted for; checked against the authority. */
  readonly parentInvocationCallId: string;
  /** The MCP server command (an absolute node path) and its argv, incl. endpoint and token. */
  readonly command: string;
  readonly args: readonly string[];
  /** A Claude parent's `--max-turns` for this call; absent means the CLI's own default. */
  readonly parentMaxTurns?: number;
}

export interface HarnessInvokeOptions {
  /** A delegated child: one text answer, no built-in tool, one agent turn. Set only by the delegation host. */
  readonly textChild?: true;
  /** Present only when the bound decision lets this parent node delegate. */
  readonly delegation?: DelegationSurface;
  /** Host request to stop the call (delegation timeout, cancellation, parent exit). */
  readonly signal?: AbortSignal;
}

export type TerminationState = "confirmed" | "unknown";

/** Attach the adapter's observation of whether a terminated process actually closed. */
export function markTermination<E extends Error>(error: E, state: TerminationState): E {
  Object.defineProperty(error, "termination", { value: state, enumerable: false, configurable: true });
  return error;
}

export function terminationOf(error: unknown): TerminationState | undefined {
  const value = (error as { termination?: unknown } | null)?.termination;
  return value === "confirmed" || value === "unknown" ? value : undefined;
}

/** Did the host ask this call to stop? (the signal fired) */
export function stopRequested(options: HarnessInvokeOptions | undefined): boolean {
  return options?.signal?.aborted === true;
}

/**
 * Text-node confinement. Default ON: a Claude worker that holds no tool grant runs with no built-in tool and
 * one agent turn, and a Codex worker runs under the read-only permission profile instead of the legacy sandbox
 * (a Codex worker is text-only by qualification). Workers that were granted tools are unaffected.
 *
 * `AEGIS_TEXT_NODE_CONFINEMENT=0` is the explicit compatibility opt-out. An opted-out run is NOT confined:
 * a tool-less Claude node keeps the CLI's default built-in read tools and turn limit, and Codex uses the
 * legacy `--sandbox read-only`, which can read the whole disk. Any other value (including unset) keeps it on.
 */
export const TEXT_NODE_CONFINEMENT_ENV = "AEGIS_TEXT_NODE_CONFINEMENT" as const;
export const textNodeConfinementOn = (env: NodeJS.ProcessEnv = process.env): boolean => env[TEXT_NODE_CONFINEMENT_ENV] !== "0";

/**
 * I-03: no-built-in-tool mode for the three no-tool roles (Spec Agent, Plan Agent, Audit Judge). Default OFF.
 *
 * Those roles are always given explicit `--disallowedTools` denials for the write, shell, network, delegation AND
 * built-in read tools. `AEGIS_ROLE_NO_BUILTIN_TOOLS=1` additionally passes `--tools ""`, which removes every built-in
 * tool instead of naming them. It is opt-in because the three roles depend on `--json-schema` structured output, and
 * whether a given Claude Code version still produces structured output with every built-in tool removed has NOT been
 * verified on a real CLI. Any other value (including unset) leaves it off.
 */
export const ROLE_NO_BUILTIN_TOOLS_ENV = "AEGIS_ROLE_NO_BUILTIN_TOOLS" as const;
export const roleNoBuiltinToolsOn = (env: NodeJS.ProcessEnv = process.env): boolean => env[ROLE_NO_BUILTIN_TOOLS_ENV] === "1";
