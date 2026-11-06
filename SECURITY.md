# Security

This is a historical research archive with development paused. There is no supported production version, security guarantee, response commitment, or SLA. Do not rely on the code as a security boundary. No private reporting channel is represented as available. Do not publish credentials, personal information, or private logs when discussing findings.

The historical CLI classification is Developer Preview / Restricted Research Preview. The local process assumes the same user and a single operator. No operating-system sandbox is provided. It does not make hostile or untrusted workspaces safe and is not a multi-user system. Approval is not enterprise identity and access management.

HMAC integrity depends on the key staying secret; it is not provider attestation and does not prove model statements. Deterministic checks are limited to those rules; the truth of arbitrary work cannot be proven by Aegis. Artifact review concerns a declared, historical file snapshot and does not cover the current repository state. See KNOWN_LIMITATIONS.md for all five unresolved critical concerns.

## Child environment and reporting

Exported variables are not a permission override. With the empty approved binding used by the retained Claude Code path, unapproved provider/endpoint, credential, proxy, and loader/runtime-injection variables are removed from child environments. Other experimental adapters have explicit approved-environment bindings; this does not authorize a user to bypass recorded decisions. Doctor reports removed-variable counts, not credential names or values. Environment filtering is not an OS sandbox or proof of provider authentication.

Feedback and reporting: development is paused, with no maintained Private Alpha intake or response SLA. Do not publish credentials, personal information, or private logs. See [CONTRIBUTING.md](CONTRIBUTING.md) for provenance requirements.
