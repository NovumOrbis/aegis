import { describe, expect, it } from "vitest";
import {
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

  it("lists no real DeepSeek configuration: only the offline fixture is recognised", () => {
    expect(Object.keys(DEEPSEEK_TEXT_PROFILES)).toEqual([DEEPSEEK_OFFLINE_FIXTURE_PROFILE]);
    expect(DEEPSEEK_TEXT_PROFILES[DEEPSEEK_OFFLINE_FIXTURE_PROFILE]!.qualification).toBe("offline_fixture_only");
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
    expect(Object.values(DEEPSEEK_TEXT_PROFILES).some((p) => p.qualification === "real")).toBe(false);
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
