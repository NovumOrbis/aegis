import { describe, expect, it } from "vitest";
import {
  deepseekProfileProblem,
  deepseekRecordProblem,
  OFFLINE_FIXTURE_PROFILES_ENV,
  deepseekQualification,
  DEEPSEEK_OFFLINE_FIXTURE_PROFILE,
  DEEPSEEK_TEXT_PROFILES,
  deepseekTextProfileProblem,
  deepseekWorkerFromVerified,
  isDeepseekWorkerRecord,
  launchArgsBindModel,
  parseDeepseekVerified,
  resolveDeepseekLaunchArgs,
} from "./deepseek-acp-config.js";
import { computeDecisionId } from "./policy-decision-guard.js";
import type { PolicyDecision } from "./policy-gate.js";

const SHA = "a".repeat(64);
const record = { executableSha256: SHA, acpProtocolVersion: 1, launchArgs: ["acp", "--model", "{model}"] };

describe("deepseekVerified record", () => {
  it("accepts a well-formed record and copies it", () => {
    const parsed = parseDeepseekVerified(record)!;
    expect(parsed).toEqual(record);
    expect(deepseekWorkerFromVerified(parsed)).toEqual(record);
    expect(isDeepseekWorkerRecord(parsed)).toBe(true);
  });

  it.each([
    ["no digest", { ...record, executableSha256: undefined }],
    ["a short digest", { ...record, executableSha256: "abc" }],
    ["an upper-case digest", { ...record, executableSha256: "A".repeat(64) }],
    ["no protocol version", { ...record, acpProtocolVersion: undefined }],
    ["a non-integer protocol version", { ...record, acpProtocolVersion: 1.5 }],
    ["protocol version 0", { ...record, acpProtocolVersion: 0 }],
    ["no launch args", { ...record, launchArgs: undefined }],
    ["a non-string launch arg", { ...record, launchArgs: ["acp", 3] }],
    ["a NUL in a launch arg", { ...record, launchArgs: ["a\0b"] }],
    ["too many launch args", { ...record, launchArgs: Array.from({ length: 33 }, () => "x") }],
    ["an overlong launch arg", { ...record, launchArgs: ["x".repeat(513)] }],
    ["an array", [record]],
    ["null", null],
  ])("rejects %s", (_name, value) => {
    expect(parseDeepseekVerified(value)).toBeNull();
    expect(isDeepseekWorkerRecord(value)).toBe(false);
  });

  it("substitutes the bound model into the argv and says whether it was passed", () => {
    expect(resolveDeepseekLaunchArgs(record, "deepseek-chat")).toEqual(["acp", "--model", "deepseek-chat"]);
    expect(resolveDeepseekLaunchArgs({ ...record, launchArgs: ["--model={model}", "{model}"] }, "m")).toEqual(["--model=m", "m"]);
    expect(launchArgsBindModel(record)).toBe(true);
    expect(launchArgsBindModel({ ...record, launchArgs: ["acp"] })).toBe(false);
  });
});

describe("DeepSeek Text/Consult tool boundary", () => {
  const verifiedFixture = { ...record, textProfile: DEEPSEEK_OFFLINE_FIXTURE_PROFILE };

  it("lists exactly one real DeepSeek configuration (dsh Text/Consult, by operator release): the fixture is offline-only and dsh Review/Implement are static-unverified", () => {
    const entries = Object.entries(DEEPSEEK_TEXT_PROFILES);
    expect(entries.map(([id]) => id).sort()).toEqual([
      DEEPSEEK_OFFLINE_FIXTURE_PROFILE, "dsh-v0.2.1-rc.3/implement", "dsh-v0.2.1-rc.3/review", "dsh-v0.2.1-rc.3/text_consult",
    ].sort());
    expect(entries.filter(([, p]) => p.qualification === "offline_fixture_only").map(([id]) => id)).toEqual([DEEPSEEK_OFFLINE_FIXTURE_PROFILE]);
    expect(entries.filter(([, p]) => p.kind === "dsh" && p.profile !== "text_consult").every(([, p]) => p.qualification === "pinned_static_unverified")).toBe(true);
    expect(entries.filter(([, p]) => (p.qualification as string) === "real").map(([id]) => id)).toEqual(["dsh-v0.2.1-rc.3/text_consult"]);
  });

  it("an identity record (digest, protocol version, argv) is never enough", () => {
    expect(deepseekTextProfileProblem(record)).toMatch(/tool boundary is unverified.*no recognised textProfile/);
    expect(deepseekTextProfileProblem({ ...record, launchArgs: ["acp"] })).toMatch(/unverified/);
  });

  it.each([
    ["an unknown profile id", { ...verifiedFixture, textProfile: "deepseek-rc.3-base" }],
    ["a prototype-chain id", { ...verifiedFixture, textProfile: "constructor" }],
    ["a different argv", { ...verifiedFixture, launchArgs: ["acp", "--model", "{model}", "--yolo"] }],
    ["a different protocol version", { ...verifiedFixture, acpProtocolVersion: 2 }],
  ])("refuses %s", (_name, value) => {
    expect(deepseekTextProfileProblem(value, { [OFFLINE_FIXTURE_PROFILES_ENV]: "1" })).toMatch(/tool boundary is unverified/);
  });

  it("the fixture profile is not admissible by default, only under the exact offline-test input", () => {
    for (const env of [{}, { [OFFLINE_FIXTURE_PROFILES_ENV]: "" }, { [OFFLINE_FIXTURE_PROFILES_ENV]: "0" }, { [OFFLINE_FIXTURE_PROFILES_ENV]: "true" }]) {
      expect(deepseekTextProfileProblem(verifiedFixture, env)).toMatch(/offline test fixture, not a real qualification/);
    }
    expect(deepseekTextProfileProblem(verifiedFixture, { [OFFLINE_FIXTURE_PROFILES_ENV]: "1" })).toBeNull();
  });

  it("derives the qualification from the profile id: the fixture is never real, nothing else is qualified", () => {
    expect(deepseekQualification(verifiedFixture)).toBe("offline_fixture_only");
    expect(deepseekQualification(record)).toBe("unqualified");
    expect(deepseekQualification({ ...record, textProfile: "deepseek-rc.3-base" })).toBe("unqualified");
    expect(deepseekQualification({ ...record, textProfile: "constructor" })).toBe("unqualified");
    // Only the released dsh Text/Consult holds "real"; the fixture never does.
    expect(DEEPSEEK_TEXT_PROFILES[DEEPSEEK_OFFLINE_FIXTURE_PROFILE]!.qualification).not.toBe("real");
    expect(Object.entries(DEEPSEEK_TEXT_PROFILES).filter(([, p]) => p.qualification === "real").map(([id]) => id)).toEqual(["dsh-v0.2.1-rc.3/text_consult"]);
  });

  it("admits exactly the recognised fixture configuration (under the offline-test input)", () => {
    expect(deepseekTextProfileProblem(verifiedFixture, { [OFFLINE_FIXTURE_PROFILES_ENV]: "1" })).toBeNull();
    expect(parseDeepseekVerified(verifiedFixture)).toEqual(verifiedFixture);
    expect(deepseekWorkerFromVerified(verifiedFixture)).toEqual(verifiedFixture);
  });

  it("rejects a malformed textProfile at parse time", () => {
    expect(parseDeepseekVerified({ ...record, textProfile: 3 })).toBeNull();
    expect(parseDeepseekVerified({ ...record, textProfile: "" })).toBeNull();
  });
});

describe("deepseekWorker is part of the decision identity", () => {
  const base = {
    executionId: "exec_x", riskLevel: "L2", autoExecute: false, requireExecutionApproval: true,
    maxConcurrency: 1, executor: "claude", decidedAt: "2026-10-25T00:00:00.000Z",
    projectIdentity: { name: "p", canonicalRoot: "/p", gitRemote: null }, policySource: { path: "/p/policy.json", present: false, sha256: null, signature: "absent" },
    providerEndpoints: {}, nodes: {},
  } as unknown as PolicyDecision;

  it("changes when the pinned executable, protocol version or launch argv changes", () => {
    const withPin = (pin: unknown) => computeDecisionId({ ...base, deepseekWorker: pin } as PolicyDecision);
    const id = withPin(record);
    expect(id).not.toBe(computeDecisionId(base));
    expect(withPin({ ...record, executableSha256: "b".repeat(64) })).not.toBe(id);
    expect(withPin({ ...record, acpProtocolVersion: 2 })).not.toBe(id);
    expect(withPin({ ...record, launchArgs: ["acp", "--model", "{model}", "--allow-all"] })).not.toBe(id);
    expect(withPin(record)).toBe(id);
  });

  it("leaves a decision without a DeepSeek worker unchanged", () => {
    expect(computeDecisionId(base)).toBe(computeDecisionId({ ...base }));
  });
});


describe("native DeepSeek Profiles and the pinned dsh configurations", () => {
  const ENTRY = { path: "/opt/aegis/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js", sha256: "c".repeat(64) };
  const dsh = (profile: "text_consult" | "review" | "implement") => ({
    ...record, launchArgs: ["--profile", `aegis-${profile.replace("_", "-")}`, "--from-default-profile", "acp", "--patch", "{overlay}"],
    launchEntry: ENTRY,
  });
  const offline = { [OFFLINE_FIXTURE_PROFILES_ENV]: "1" };

  it("a pinned dsh Review or Implement Profile is never admissible, with or without the offline-test input", () => {
    for (const profile of ["review", "implement"] as const) {
      const id = `dsh-v0.2.1-rc.3/${profile}`;
      const named = { ...dsh(profile), nativeProfiles: { [profile]: id } };
      for (const env of [{}, offline]) {
        expect(deepseekProfileProblem(named, profile, env)).toMatch(/defined from the pinned dsh release but has not been verified in a real run/);
        expect(deepseekProfileProblem(named, profile, env)).toMatch(/a static configuration or a --dump-config check is not a qualification/);
      }
      expect(deepseekQualification(named, profile)).toBe("pinned_static_unverified");
    }
  });
  it("the released dsh Text/Consult Profile is admissible only as a complete record: matching argv, entry script and protocol", () => {
    const id = "dsh-v0.2.1-rc.3/text_consult";
    const named = { ...dsh("text_consult"), textProfile: id };
    for (const env of [{}, offline]) expect(deepseekProfileProblem(named, "text_consult", env)).toBeNull();
    expect(deepseekQualification(named, "text_consult")).toBe("real");
    const { launchEntry: _omitted, ...withoutEntry } = named;
    expect(deepseekProfileProblem(withoutEntry, "text_consult")).toMatch(/launches an interpreter/);
    expect(deepseekProfileProblem({ ...named, launchArgs: ["-e", "x", ...named.launchArgs] }, "text_consult")).toMatch(/does not match the verified/);
    expect(deepseekProfileProblem({ ...named, acpProtocolVersion: 2 }, "text_consult")).toMatch(/does not match the verified/);
    // Released for Text/Consult only: the same record cannot serve Review or Implement.
    expect(deepseekProfileProblem({ ...named, nativeProfiles: { review: id } }, "review")).toMatch(/is a Text\/Consult configuration, not a Review one/);
  });
  it("a dsh Profile launches an interpreter, so the record must name the entry script; a direct executable must not", () => {
    const named = { ...dsh("review"), nativeProfiles: { review: "dsh-v0.2.1-rc.3/review" } };
    const { launchEntry: _omitted, ...withoutEntry } = named;
    expect(deepseekProfileProblem(withoutEntry, "review")).toMatch(/launches an interpreter.*entry script \(launchEntry\).*does not approve a script/s);
    expect(deepseekProfileProblem(named, "review")).toMatch(/defined from the pinned dsh release/);
    const fixture = { ...record, textProfile: DEEPSEEK_OFFLINE_FIXTURE_PROFILE, launchEntry: ENTRY };
    expect(deepseekProfileProblem(fixture, "text_consult", offline)).toMatch(/runs the executable directly.*must not name an entry script/);
  });
  it("a launch cannot smuggle interpreter flags or another script: the argv must equal the verified one", () => {
    const named = { ...dsh("review"), nativeProfiles: { review: "dsh-v0.2.1-rc.3/review" } };
    for (const launchArgs of [["-e", "process.exit(0)", ...named.launchArgs], ["--require", "/tmp/x.js", ...named.launchArgs], ["/tmp/other.js", ...named.launchArgs]]) {
      expect(deepseekProfileProblem({ ...named, launchArgs }, "review")).toMatch(/does not match the verified/);
    }
  });
  it("a persistent DSH_HOME is an absolute path, belongs only to a dsh launch, and survives the decision copy", () => {
    const named = { ...dsh("review"), nativeProfiles: { review: "dsh-v0.2.1-rc.3/review" }, dshHome: "/Users/me/aegis-dsh-account" };
    expect(deepseekProfileProblem(named, "review")).toMatch(/defined from the pinned dsh release/);
    const fixture = { ...record, textProfile: DEEPSEEK_OFFLINE_FIXTURE_PROFILE, dshHome: "/Users/me/aegis-dsh-account" };
    expect(deepseekProfileProblem(fixture, "text_consult", offline)).toMatch(/must not name a DSH_HOME/);
    const base = { executableSha256: "a".repeat(64), acpProtocolVersion: 1, launchArgs: ["x"], textProfile: "p" };
    expect(deepseekWorkerFromVerified(parseDeepseekVerified({ ...base, dshHome: "/h" })!).dshHome).toBe("/h");
    for (const bad of ["relative", "", 3, "/a\0b", "/" + "x".repeat(1100)]) expect(parseDeepseekVerified({ ...base, dshHome: bad })).toBeNull();
  });
  it("the entry script is parsed strictly and survives the decision copy", () => {
    const base = { executableSha256: "a".repeat(64), acpProtocolVersion: 1, launchArgs: ["x"], textProfile: "p" };
    expect(parseDeepseekVerified({ ...base, launchEntry: ENTRY })).toMatchObject({ launchEntry: ENTRY });
    expect(deepseekWorkerFromVerified(parseDeepseekVerified({ ...base, launchEntry: ENTRY })!).launchEntry).toEqual(ENTRY);
    for (const bad of [{ path: "relative/bin.js", sha256: ENTRY.sha256 }, { path: ENTRY.path, sha256: "xyz" }, { path: ENTRY.path }, { path: ENTRY.path, sha256: ENTRY.sha256, extra: 1 }, { path: "/a\0b", sha256: ENTRY.sha256 }, "/x", null]) {
      expect(parseDeepseekVerified({ ...base, launchEntry: bad })).toBeNull();
    }
  });
  it("a Profile id cannot serve another Profile", () => {
    const review = { ...dsh("review"), nativeProfiles: { implement: "dsh-v0.2.1-rc.3/review" } };
    expect(deepseekProfileProblem(review, "implement")).toMatch(/is a Review configuration, not a Implement one/);
    expect(deepseekProfileProblem({ ...record, nativeProfiles: { review: "dsh-v0.2.1-rc.3/review" } }, "review")).toMatch(/does not match the verified/);
    expect(deepseekProfileProblem({ ...record, nativeProfiles: { review: "made-up" } }, "review")).toMatch(/is not a configuration Aegis has verified/);
    expect(deepseekProfileProblem(record, "implement")).toMatch(/names no recognised nativeProfiles\.implement/);
  });
  it("the fixture still serves only Text/Consult", () => {
    const fixture = { ...record, textProfile: DEEPSEEK_OFFLINE_FIXTURE_PROFILE };
    expect(deepseekProfileProblem(fixture, "text_consult", offline)).toBeNull();
    expect(deepseekProfileProblem({ ...fixture, nativeProfiles: { review: DEEPSEEK_OFFLINE_FIXTURE_PROFILE } }, "review", offline)).toMatch(/is a Text\/Consult configuration, not a Review one/);
  });
  it("parses and copies nativeProfiles, and rejects a malformed one", () => {
    const withNative = { ...record, nativeProfiles: { review: "dsh-v0.2.1-rc.3/review", implement: "dsh-v0.2.1-rc.3/implement" } };
    expect(parseDeepseekVerified(withNative)).toEqual(withNative);
    expect(deepseekWorkerFromVerified(parseDeepseekVerified(withNative)!)).toEqual(withNative);
    for (const bad of [{ danger: "x" }, { review: 3 }, { review: "" }, {}, "review", ["review"]]) {
      expect(parseDeepseekVerified({ ...record, nativeProfiles: bad })).toBeNull();
    }
  });
  it("a whole record is inadmissible unless it names a profile and every profile it names is admissible", () => {
    expect(deepseekRecordProblem(record)).toMatch(/names no recognised textProfile/);
    const fixture = { ...record, textProfile: DEEPSEEK_OFFLINE_FIXTURE_PROFILE };
    expect(deepseekRecordProblem(fixture, offline)).toBeNull();
    expect(deepseekRecordProblem(fixture, {})).toMatch(/offline test fixture/);
    expect(deepseekRecordProblem({ ...fixture, nativeProfiles: { review: "dsh-v0.2.1-rc.3/review" } }, offline)).toMatch(/does not match|not a Review/);
  });
});
