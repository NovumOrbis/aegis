/**
 * Initial Public Pre-Alpha Demo capability set.
 *
 * This is a compile-time constant. Re-enabling a capability requires a source
 * change and a new acceptance review; there is no runtime configuration path.
 */
export const DEMO_CAPABILITIES = Object.freeze({
  moa: false,
  checkpointResume: false,
  executionResume: false,
  learnedPatternReuse: false,
} as const);

export type CapabilityName = keyof typeof DEMO_CAPABILITIES;

export const CAPABILITY_DISABLED_CODE = "capability_disabled" as const;

export class CapabilityDisabledError extends Error {
  readonly code = CAPABILITY_DISABLED_CODE;

  constructor(readonly capability: string, readonly site: string) {
    super(`Capability "${capability}" is disabled at ${site}`);
    this.name = "CapabilityDisabledError";
  }
}

export function isCapabilityEnabled(name: string): boolean {
  return (DEMO_CAPABILITIES as Record<string, boolean>)[name] === true;
}

export function assertCapabilityEnabled(name: CapabilityName, site: string): void {
  if (!isCapabilityEnabled(name)) {
    throw new CapabilityDisabledError(name, site);
  }
}

export function capabilityReport(): Record<CapabilityName, boolean> {
  return { ...DEMO_CAPABILITIES };
}
