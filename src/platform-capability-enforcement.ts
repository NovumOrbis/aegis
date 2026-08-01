/** Production capability preflight. Kept separate so C19 can fault-inject the
 * real probe dependency without adding a caller-controlled bypass to security
 * entrypoints. */
import { lstatSync, realpathSync } from "fs";
import { resolve } from "path";
import {
  assertCapability,
  assertCapabilityRecordBinding,
  MissingCapabilityError,
  probeCapabilities,
  type CapabilityName,
  type CapabilityRecord,
} from "./platform-capabilities.js";

const capabilityCache = new Map<string, CapabilityRecord>();

/**
 * Resolve the probe root without ever probing through a link at its final
 * component.
 *
 * `probeCapabilities` performs REAL mutations — `mkdir`, `write`, `symlink`,
 * `rename` — inside the resolved root. Resolving the requested root with
 * `realpathSync` before observing it therefore hands those mutations to
 * whatever a substituted final component points at, i.e. an attacker-chosen
 * directory, and does so before any caller has captured an authority domain.
 * The final component is observed no-follow first and must already be a
 * directory; only then may alias resolution run, and the resolved object must
 * still be the object that observation named. Pathname re-resolution is never
 * authoritative on its own.
 */
function resolveProbeRoot(root: string, operationContext: string): string {
  const requested = resolve(root);
  let observed;
  try {
    observed = lstatSync(requested, { bigint: true });
  } catch (err) {
    throw new MissingCapabilityError(
      "lstat_dev_ino",
      operationContext,
      `capability root ${requested} cannot be observed: ` +
        `${(err as NodeJS.ErrnoException).code ?? String(err)}`
    );
  }
  if (observed.isSymbolicLink() || !observed.isDirectory()) {
    throw new MissingCapabilityError(
      "symlink_detection",
      operationContext,
      `capability root ${requested} is not a directory when observed without following a link`
    );
  }
  if (observed.ino === 0n) {
    throw new MissingCapabilityError(
      "lstat_dev_ino",
      operationContext,
      `capability root ${requested} reports unusable inode 0`
    );
  }
  const physicalRoot = realpathSync(requested);
  const resolved = lstatSync(physicalRoot, { bigint: true });
  if (!resolved.isDirectory() || resolved.ino === 0n ||
      resolved.dev !== observed.dev || resolved.ino !== observed.ino) {
    throw new MissingCapabilityError(
      "lstat_dev_ino",
      operationContext,
      `capability root ${requested} does not resolve to the object observed at it`
    );
  }
  return physicalRoot;
}

/** Probe, bind and fail closed for every primitive a production operation uses. */
export function requireFilesystemCapabilities(
  root: string,
  operationContext: string,
  required: readonly CapabilityName[]
): CapabilityRecord {
  const physicalRoot = resolveProbeRoot(root, operationContext);
  const cacheKey = `${process.platform}\0${physicalRoot}\0${operationContext}`;
  let record = capabilityCache.get(cacheKey);
  if (record) {
    try {
      assertCapabilityRecordBinding(record, physicalRoot, operationContext);
    } catch {
      capabilityCache.delete(cacheKey);
      record = undefined;
    }
  }
  record ??= probeCapabilities(physicalRoot, operationContext);
  assertCapabilityRecordBinding(record, physicalRoot, operationContext);
  for (const name of required) assertCapability(record, name, operationContext);
  capabilityCache.set(cacheKey, record);
  return record;
}
