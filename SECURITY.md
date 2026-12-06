# Security

This is the source of an experimental reference implementation whose active development has stopped. It is not a production system, it holds no security certification, and it is not maintained. There is no supported production version, security guarantee, response commitment, or SLA. Do not rely on the code as a security boundary. No private reporting channel is represented as available. Do not publish credentials, personal information, or private logs when discussing findings.

The historical CLI classification is Developer Preview / Restricted Research Preview. The local process assumes the same user and a single operator. No operating-system sandbox is provided. It does not make hostile or untrusted workspaces safe and is not a multi-user system. Approval is not enterprise identity and access management.

HMAC integrity depends on the key staying secret; it is not provider attestation and does not prove model statements. Deterministic checks are limited to those rules; the truth of arbitrary work cannot be proven by Aegis. Artifact review concerns a declared, historical file snapshot and does not cover the current repository state. See KNOWN_LIMITATIONS.md for the five critical concerns and their current state.

Specific limits of the local controls:

- `verify-chain` does not detect removal of the newest audit entries or of the whole log, and by default the HMAC key file is stored in the same directory as the log. `verify-chain --recover-torn-tail` removes only an unterminated, unparsable final fragment and does not change this.
- The target directory is bound to the run record, not to the approval evidence or the hashed decision.
- The dashboard sets its session cookie for any browser that loads its page from a loopback host name. It cannot tell apart other local processes or other users of the same machine.
- Claude Code calls read the operator's user-level settings, including hooks. Settings inside the target repository are not read.
- An unsigned `policy.json` is accepted; a policy file can add commands (project checks) that Aegis will run after the plan's work. Treat write access to the Aegis state directory as equivalent to approving commands.
- The planner, spec and review calls are asked to run without tools through explicit CLI denials; enforcement by the third-party CLI was not checked on a real CLI.
- Further limits found by reading the source in November 2026 are listed in KNOWN_LIMITATIONS.md under "Found by reading the source in the reviews of 18 to 22 November 2026": the legacy approval ledger, the empty-key read path, environment variables that redirect the policy file and the audit log, project checks, personal memory outside the state root, and unescaped fields in the dashboard.

## Child environment and reporting

Exported variables are not a permission override. With the empty approved binding used by the retained Claude Code path, unapproved provider/endpoint, credential, proxy, and loader/runtime-injection variables are removed from child environments. Other experimental adapters have explicit approved-environment bindings; this does not authorize a user to bypass recorded decisions. The removal works from a list of name patterns and is not complete: cloud credentials such as `AWS_SECRET_ACCESS_KEY` and TLS settings such as `NODE_TLS_REJECT_UNAUTHORIZED` are among the variables that still reach the child (KNOWN_LIMITATIONS.md). Doctor reports removed-variable counts, not credential names or values. Environment filtering is not an OS sandbox or proof of provider authentication.

Local records are private material. The state directory (`./.aegis` or `AEGIS_ROOT`) holds goals, plans, approvals, the audit log, task output and captured file snapshots, none of it redacted. Three diagnostic variables, off by default (`AEGIS_CLAUDE_STDOUT_TRACE_FILE`, `AEGIS_CODEX_STDOUT_TRACE_FILE`, `AEGIS_ACP_TRACE_FILE`), append the raw output of a harness to a file you name. That file is written without redaction and with no special permissions; it holds prompts, replies, tool metadata and absolute paths, and can hold any sensitive value that passed through them. A source comment that says such a trace never contains credentials is not a guarantee. Do not enable these in normal use, and do not share the files.

Feedback and reporting: development has stopped, with no maintained Private Alpha intake or response SLA. Do not publish credentials, personal information, or private logs. See [CONTRIBUTING.md](CONTRIBUTING.md) for provenance requirements.
