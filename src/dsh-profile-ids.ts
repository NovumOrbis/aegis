/** Leaf module: the pinned dsh release and its Profile ids (no imports, so any module may use it). */
export const DSH_PINNED_VERSION = "dsh-v0.2.1-rc.3" as const;
/** The same release as the npm package version (`@deepseek-ai/dsh`). */
export const DSH_NPM_VERSION = "0.2.1-rc.3" as const;
export type DshProfile = "text_consult" | "review" | "implement";

/** The id Aegis recognises for each Profile of the pinned release (carried in deepseekVerified). */
export const dshProfileId = (profile: DshProfile): string => `${DSH_PINNED_VERSION}/${profile}`;
export const dshProfileFromId = (id: string): DshProfile | null =>
  (["text_consult", "review", "implement"] as const).find((p) => dshProfileId(p) === id) ?? null;
