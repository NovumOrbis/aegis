# Experimental Codex and DeepSeek workers

This is a reference for how the experimental non-Claude workers are wired in
this source snapshot. Aegis is an experimental reference implementation; active
development has stopped, nothing here is a supported workflow, and none of it
is production-ready. Verified against the source of this snapshot by reading
it; the behaviours below were not exercised against live Codex or DeepSeek
services as part of this document.

Claude Code is the default executor and the only executor for the Spec Agent,
Plan Agent and Audit Judge. This guide shows how an operator could additionally
qualify a **text-only** Codex worker and a **text-only** DeepSeek (dsh) worker,
and optionally let a worker ask another harness one bounded question
(`aegis_delegate`). Both are experimental and require an operator-written
record (section 5); without one no such worker is admitted.

Read [`known-limitations.md`](known-limitations.md) first. In short: these
workers have no write, shell, network or git authority; the model id Aegis
records is the id it *asked for*; cost is not recorded for them; and verified
AI planning or review with non-Claude workers has **not** been demonstrated.

## What is and is not supported

| Supported (experimental) | Not supported |
|---|---|
| Codex worker: role `task_executor`, profile `text_consult`, catalog-verified model | Codex `review` / `implement` / `project_check` profiles (wired but disabled; `project_check` not wired) |
| DeepSeek worker: dsh `0.2.1-rc.3`, profile `text_consult`, over ACP, account login | DeepSeek API-key use, dsh `review` / `implement` profiles, other dsh versions |
| `aegis_delegate`: depth 1, at most `maxPerInvocation` calls per invocation (policy value, default 2, ceiling 5), child has no tools | Recursive delegation, delegation with write/shell/network |
| Manual plan approval (CLI or dashboard) | Unattended approval |

Source: `src/execution-profile.ts:31-47` (`HARNESS_PROFILE_SUPPORT`),
`:100-135` (wired-but-disabled native profiles), `src/delegation-grant.ts:16-23`.

A node can be served by Codex or DeepSeek only if its declared capabilities
express no tool at all: any `fileRead`, `fileWrite` or `shell` requirement maps
to a profile these harnesses cannot hold, `network` and git are refused, and L4
nodes are never admitted (`src/execution-profile.ts:150-157`,
`src/policy-gate.ts`).

## 1. Prerequisites

- macOS is where this was developed; other platforms were not validated.
  Node.js 20 or newer (`package.json` `engines`).
- `npm install && npm run build` in the Aegis checkout. `dist/` must exist,
  including `dist/delegate-mcp-bridge.js` if you use delegation
  (`src/delegation.ts:510-513`).
- A trusted target repository, registered with
  `aegis project init <name> --working-dir <path>`. A run edits it in place;
  Aegis does not isolate it. Do not point Aegis at a repository you do not
  trust.

## 2. Claude Code (default executor)

```bash
npm install -g @anthropic-ai/claude-code
claude          # log in interactively once; `aegis doctor` reports credential-auth: NOT_PROVABLE
```

The `claude` that Aegis resolves on `PATH` must be a native executable. Aegis refuses a file that begins with `#!` (`UNSUPPORTED_EXECUTOR_FORMAT`, `src/executor-identity.ts`), and the launcher of an npm global install is typically such a script. In that case `aegis doctor` reports the CLI as not discoverable and advises installing it, although it is installed; use a native Claude Code binary instead.

Aegis resolves and hashes the `claude` binary at approval. To pin a specific
one, export `AEGIS_EXECUTOR=/absolute/path/to/claude` before approving
(`src/decision-store.ts:215-222`). The variable is selection input at capture
time only; nothing downstream reads it.

Claude workers are started with `--setting-sources user` and `--settings {}`
(`src/subagent-bridge.ts`), so a target repository's own `.claude`
settings and hooks are not loaded in a worker.

## 3. Codex

1. Install a Codex CLI and note its absolute path. Aegis hashes that exact
   file.
2. Use an **isolated Codex home** so the worker never touches your normal one:

   ```bash
   mkdir -m 700 "$HOME/.aegis-codex-home"
   CODEX_HOME="$HOME/.aegis-codex-home" HOME="$HOME/.aegis-codex-home" /abs/path/to/codex login
   export AEGIS_CODEX_HOME="$HOME/.aegis-codex-home"      # absolute path; becomes CODEX_HOME and HOME of the Codex executable only
   export AEGIS_CODEX_EXECUTOR=/abs/path/to/codex
   ```

   `AEGIS_CODEX_HOME` must be absolute and is given only to the Codex
   executable (`src/decision-store.ts:89-97`); `AEGIS_CODEX_EXECUTOR` is read
   only at approval time (`src/decision-store.ts:204-210`).
3. Record what you verified. `executableSha256` is the SHA-256 of the file at
   `AEGIS_CODEX_EXECUTOR`; `modelInfo` is that Codex version's full `ModelInfo`
   object for the model you bind (Aegis forces every tool-granting field off):

   ```bash
   shasum -a 256 /abs/path/to/codex
   /abs/path/to/codex debug models > models.json     # pick the entry whose "slug" is your model
   ```

   Without a matching record no Codex worker is admitted
   (`src/policy-gate.ts`).

Codex is launched as `codex exec --json ... --skip-git-repo-check --ephemeral
--ignore-user-config --ignore-rules -C <cwd> -m <model>` with every feature
Aegis knows to disable switched off and an empty MCP server set
(`src/codex-cli-adapter.ts:104-125`).

## 4. DeepSeek (dsh)

1. Install the pinned release into a directory you control and note two
   things: the Node interpreter and the absolute path of `lib/bin.js`.

   ```bash
   mkdir dsh-install && cd dsh-install
   npm install @deepseek-ai/dsh@0.2.1-rc.3
   realpath node_modules/@deepseek-ai/dsh/lib/bin.js
   shasum -a 256 node_modules/@deepseek-ai/dsh/lib/bin.js
   ```

2. Create a **dedicated, persistent `DSH_HOME`** for the DeepSeek account
   login: an absolute canonical path, owned by you, mode `0700`, not inside or
   containing the workspace. Log in to dsh once with that `DSH_HOME` (account
   login; Aegis never reads anything in it and never uses an API key).
3. `AEGIS_DEEPSEEK_EXECUTOR` is the **interpreter**, not dsh itself:

   ```bash
   export AEGIS_DEEPSEEK_EXECUTOR="$(command -v node)"
   ```

   The record below pins the interpreter's hash **and** the one script
   (`lib/bin.js`, absolute path + SHA-256). The dsh *overlay* (every tool row
   disabled, session-log upload off, `reasoningEffort low`, small output cap,
   no retries) is generated by Aegis for each launch from the profile id; you
   do not write it (`src/dsh-profile.ts:156-177`). Only `lib/bin.js` is
   hash-pinned, not the rest of the dsh package tree.

## 5. Minimal `policy.json`

Location: `<AEGIS state>/projects/<name>/policy.json`, i.e.
`.aegis/projects/<name>/policy.json` under the directory you run `aegis` from,
or under `AEGIS_ROOT` when set (`src/project-context.ts:251`). Sign it so
PolicyGate trusts it: `aegis policy-sign` (an unsigned file is accepted with a
stderr warning, `src/policy-gate.ts,710`; a present but invalid signature
refuses the policy, `:590`).

Codex only:

```json
{
  "allowedHarnesses": ["claude", "codex"],
  "codexModel": "<slug from models.json>",
  "codexVerified": {
    "executableSha256": "<sha256 of AEGIS_CODEX_EXECUTOR>",
    "modelInfo": { "...": "the full ModelInfo object for that slug, copied from `codex debug models`" }
  }
}
```

DeepSeek added:

```json
{
  "allowedHarnesses": ["claude", "codex", "deepseek-acp"],
  "deepseekModel": "deepseek-flash",
  "deepseekVerified": {
    "executableSha256": "<sha256 of the node binary at AEGIS_DEEPSEEK_EXECUTOR>",
    "acpProtocolVersion": 1,
    "launchArgs": ["--profile", "aegis-text-consult", "--from-default-profile", "acp", "--patch", "{overlay}"],
    "textProfile": "dsh-v0.2.1-rc.3/text_consult",
    "launchEntry": { "path": "<absolute path of lib/bin.js>", "sha256": "<sha256 of lib/bin.js>" },
    "dshHome": "<absolute path of the persistent DSH_HOME>"
  }
}
```

Keep `launchArgs` and `textProfile` exactly as shown; Aegis refuses any other
combination (`src/deepseek-acp-config.ts:105-127,160-170`). Fields are parsed in
`src/policy-gate.ts` and `src/deepseek-acp-config.ts:245-286`.

A node picks a worker harness through the plan's `harness_hint`. A hint naming
a text-only worker harness is honoured only if `allowedHarnesses` lists it; a
hint naming any harness that `allowedHarnesses` does not list is assigned to
`claude` instead. This clamp is **silent**: PolicyGate writes no warning, and
the assigned harness is visible only in the persisted policy decision that you
approve (`src/policy-gate.ts`). An unknown hint produces a decomposer
warning only (`src/decomposer.ts:282-283`).

A policy may instead pin one harness for every node with `harness`. The
allow-list also binds that pin: if `allowedHarnesses` is present and does not
list the pinned harness, the policy contradicts itself and PolicyGate refuses to
evaluate it, naming the node, the harness and the list. Nothing is clamped in
that case.

A policy file whose root is not a JSON object (`null`, an array, a string, a
number) is rejected as `policy_malformed`; an absent file still means the
defaults. A malformed security constraint rejects the whole policy file
(`policy_malformed`), and the message names the field. This covers
`capabilities` (an object of the four known capability names with boolean
values), `allowedHarnesses`, `allowedModels`, `requireApprovalForTypes` (known
node types only) and `prePlanRiskFloor` with its alias `pre_plan_risk_floor`
(which must agree when both are given). No run is planned from a rejected file.
Other malformed fields are still dropped with a stderr warning, and a field
that is absent keeps its default.

Optional delegation (absent means no delegation exists):

```json
{ "delegation": { "nodeTypes": ["research"], "targets": ["codex"], "maxPerInvocation": 1, "timeoutMs": 120000 } }
```

`targets` is a subset of `claude`, `codex`, `deepseek-acp`; every target also
needs its own verified record above. `nodeTypes` lists the node types whose
workers may call `aegis_delegate`. `maxPerInvocation` defaults to 2 (ceiling
5); `timeoutMs` defaults to 120000 (range 1000-600000). A malformed block is
ignored with a warning (`parseDelegationPolicy` in `src/delegation-grant.ts`). The grant is part of
the plan you approve.

## 6. Safe text-only execution

- Tool-less text nodes are confined by default: a Claude worker with no tool
  grant runs with `--tools ""` and `--max-turns 1`; a Codex worker runs under
  a generated read-only permission profile instead of the legacy sandbox; a
  DeepSeek worker runs under the text overlay
  (`src/claude-code-adapter.ts`, `src/subagent-bridge.ts,700`,
  `src/codex-cli-adapter.ts:106-107`).
- `AEGIS_TEXT_NODE_CONFINEMENT=0` opts out (any other value, or unset, keeps it
  on). An opted-out run is **not** confined: a tool-less Claude node keeps the
  CLI's default built-in tools and turn limit, and Codex runs with the legacy
  `--sandbox read-only`, which can read the whole disk
  (`src/harness-invoke-options.ts`). Do not use it with untrusted input.
- Do not set `AEGIS_OFFLINE_FIXTURE_PROFILES`, `AEGIS_ACP_TRACE_FILE`,
  `AEGIS_CLAUDE_STDOUT_TRACE_FILE` or `AEGIS_CODEX_STDOUT_TRACE_FILE` in normal
  use. The trace files record prompts, replies and absolute paths
  (`src/deepseek-acp-adapter.ts`, `src/subagent-bridge.ts`,
  `src/codex-cli-adapter.ts:427-428`).
- Text produced by one provider is forwarded to the next node's provider. Do
  not put secrets in the goal or expect Aegis to redact them.
- Executor children receive the host environment minus `AEGIS_*`, `ANTHROPIC_*`,
  `OMNIGENT_*`, `OPENAI_*`, anything ending in `_API_KEY`, `_AUTH_TOKEN`,
  `_TOKEN`, `_SECRET` or `_PROXY`, and loader/runtime-injection variables
  (`src/subagent-bridge.ts`; an approval can add back only the
  variables it names).

## 7. Run, approve, inspect

```bash
aegis project init demo --working-dir /abs/path/to/repo
aegis doctor
aegis run --goal "..."                  # drives the run to its next gate: a spec question, spec confirmation, or plan approval
aegis spec-reply <exec_id>              # answer the Spec Agent's pending question (unless --skip-spec was given)
aegis spec-confirm <exec_id>            # lock the spec
aegis governance-status <exec_id>       # plan approval, cancellation, acceptance state
aegis await-approval <exec_id>          # review the plan; type go or abort (the dashboard can decide too)
aegis run <run_id>                      # advance an existing run to its next gate or terminal state
aegis run <run_id> --status
aegis verify-chain                      # verify the audit log HMAC chain
aegis cost-summary <exec_id>
aegis replay <exec_id>
```

Every command above appears in `aegis --help` (`bin/aegis.js:2038-2086`).
Per node, `NODE_COMPLETED` records harness, requested model id, output path
and `output_sha256` (`src/execute-node.ts:1807-1826`); with delegation,
`DELEGATION_*` events record source, target, model, profile and the task/result
hashes (`src/delegation.ts:199,360,459`). Approval is a file/CLI action that
records a source label, not an authenticated person.

## 8. What is not demonstrated

- Verified AI planning or review with non-Claude workers: the real Plan Agent
  and Audit Judge run on Claude Code, and that combination with Codex or
  DeepSeek workers has not been exercised.
- Backend model identity: recorded ids are request-asserted.
- Billing-accurate cost; observed tool activity for Codex and DeepSeek (the
  ledger records `not_observed`, `src/claude-code-adapter.ts`,
  `src/codex-cli-adapter.ts:17`).
- A few real multi-harness demonstrations were run in October 2026 on earlier
  source trees (text only, stub planner and reviewer for the managed chain).
  They are summarised, with their limits, in [`history/real-harness-experiments.md`](history/real-harness-experiments.md).
  Nothing in this repository reproduces them, and none of them is a check of
  the current code.

## 9. Behaviours to know

**Normal runs vs injected test judges.** `aegis run --goal` uses the real Plan
Agent and the real Audit Judge, both on Claude Code. The orchestration library
also accepts an injected judge (`options.judge`,
`src/orchestration-runtime.ts,2119-2121`); `bin/aegis.js` never passes one.
A report from an injected judge is recorded with
`reviewer_model: injected_test_transport` and shown as
`UNVERIFIED / reviewer_test_transport` ("simulated; no model was invoked"),
never as a model verification (`src/orchestration-runtime.ts`,
`src/verification-state.ts`). `quality-score` reports `audit_pass_rate` over
audit events without simulated model reviews, `raw_audit_event_pass_rate` over
every audit event, and `simulated_review_events_excluded`
(`bin/aegis.js:277-279`).

**Codex refuses a workspace that has a Codex project config.** Under the
default confinement Codex runs with a read-only permission profile instead of
the legacy sandbox. A `.codex/` project-config layer in or above the worker's
directory (searched upward) could replace that profile with the legacy sandbox,
so Aegis refuses to dispatch the node (`WORKING_DIRECTORY_MISMATCH`, naming the
config path) instead of running beside it
(`src/codex-cli-adapter.ts:401-405`, `src/codex-native-profile.ts:97-110`).
Remove or relocate the project config, or run against a repository that has
none. `AEGIS_TEXT_NODE_CONFINEMENT=0` turns this check and the profile off
together, and the run is then not confined.

**What `--setting-sources user` does and does not do.** Claude workers load
only user-level settings, so a target repository's `.claude/settings*.json`
(including hooks) is not read. Your own user-level settings and hooks (for
example `~/.claude/settings.json`) **are** still read and trusted: a hook there
runs, with your privileges, in worker sessions. Aegis does not inspect it.
Review them before running Aegis, or use a dedicated user account. This is not
a sandbox; the boundary is the same-user, cooperative one described in
[`../SECURITY.md`](../SECURITY.md).

**Experimental status.**

| Capability | Status |
|---|---|
| Codex text-only worker | Experimental. Operator-written verified record required. |
| DeepSeek (dsh `text_consult`) worker | Experimental. Account login, pinned dsh version and entry hash required. |
| MCP delegation (`aegis_delegate`) | Experimental and off unless `policy.json` grants it. |
| Real Planner/Judge with non-Claude workers | Not exercised. |
| Model identity, cost | Request-asserted model ids; no billing-accurate cost; Codex/DeepSeek cost not recorded. |

## 10. Known limitations

See [`known-limitations.md`](known-limitations.md) and the root
[`../KNOWN_LIMITATIONS.md`](../KNOWN_LIMITATIONS.md). Nothing in this guide is
a production-readiness claim.
