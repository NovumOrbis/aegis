> **Historical design record from private development.** It describes intent and state at the time of writing and is not updated; where it differs from the code, the code and `KNOWN_LIMITATIONS.md` are authoritative. Spot-checked against the source in this snapshot: binding cookie attributes, the 8-hour idle / 24-hour absolute expiry and the 256-binding cap (`bin/aegis-dashboard.js:1962-1997`), the comment cap of 4000 characters (`src/human-governance.ts:72`), the credential format and registry lock (`src/operator-principal.ts:58-94`), and the five `bin/aegis-principal.js` actions. Labels such as G5 and G7 are internal work-package names from the private project. This is a description of local, same-user identity bookkeeping, not an authentication system; the HMAC key trust model in `SECURITY.md` applies. Active development has stopped and nothing here is a support commitment.

# Dashboard human governance (G7)

Evaluator acceptance, operator feedback, owner acknowledgement, and verification
are distinct. None of the first three grants execution approval, changes lifecycle
or cancellation, or grants deliverable/release authority. Owner eligibility grants
only permission to append owner-acknowledgement evidence for the bound project.

## Normal workflow

Connect a CLI-provisioned operator identity once through the Dashboard identity
connection dialog. The browser receives only a fresh opaque
`HttpOnly`, `SameSite=Strict` binding cookie. The credential is submitted once to
`POST /api/operator-session` and remains in the Dashboard process memory for
canonical revalidation. `GET /api/operator-session` returns a safe principal
projection and current project owner eligibility. `DELETE /api/operator-session`
disconnects and expires the cookie without revoking the provisioned credential.
These endpoints return `Cache-Control: no-store`.

The former `POST /api/execution/:id/principal` route no longer exists (an unmatched route falls through to the dashboard's 404 handling; not separately verified).
Feedback, owner acknowledgement, and evaluator acceptance reject the old raw
credential header and require the operator binding in addition to the existing
loopback, Dashboard authentication, JSON, and `X-Aegis-Request: 1` checks.

Bindings expire after 8 hours idle or 24 hours absolute, and are lost on Dashboard
restart. Rotation or revocation invalidates a binding at the next status check or
protected write. Reconnect through the dialog to receive a new handle. Tabs in one
browser profile share the cookie, so disconnect affects those tabs; separate
profiles have independent bindings. The server caps the store at 256 live
bindings and refuses new sessions while it is full.

Use **Accept as evaluator** or **Reject as evaluator** for evaluator evidence.
These actions require a live operator binding as admission, then retain the
existing Dashboard attribution and canonical acceptance writer. They do not
persist `OperatorPrincipal` provenance or claim that the shared Dashboard
credential identifies the evaluator. Terminal rejection remains final for that
candidate under G5.

Enter a comment (1–4000 characters) to submit operator/pilot feedback or record
owner acknowledgement. The latter binds the exact displayed artifact and review
snapshot; the server rechecks current owner eligibility for the canonical project.
A stale review returns HTTP 409 and requires a fresh review and human decision.
An ineligible owner receives HTTP 403 even if the UI is bypassed. Audit integrity
is checked before identity admission and again by the canonical writer; a
connected session cannot authorize a governance write when the audit chain is
invalid. Corrections to feedback or acknowledgement are new records.

The raw credential is not stored in browser state, persistent browser storage,
URLs, Run records, audit events, API projections, or logs. It exists only in the
single connect request and short-lived process-memory binding. Displayed
principal and owner eligibility are advisory; each protected write re-verifies
the credential against the canonical registry.

## Advanced local provisioning

Use the same `AEGIS_ROOT` and project selection as the Dashboard. Build first using
`npm run build`. This CLI runs locally with the OS user's administrative access to
the registry. It is intentionally not a Dashboard endpoint.

```sh
node bin/aegis-principal.js create "Alex Example"
node bin/aegis-principal.js grant PRINCIPAL_ID PROJECT_NAME
node bin/aegis-principal.js rotate PRINCIPAL_ID
node bin/aegis-principal.js revoke PRINCIPAL_ID
node bin/aegis-principal.js ungrant PRINCIPAL_ID PROJECT_NAME
```

`create` and `rotate` print JSON containing the stable principal ID and a new
credential. Deliver that credential privately to its operator. It is shown by
these commands only; the registry stores its SHA-256 digest. `rotate` revokes all
previous credentials for that principal; it does not change the principal ID.
`revoke` revokes every credential for that principal. Neither operation deletes
historical evidence. Granting ownership never changes runtime approval policy.

For the implicit legacy flat project, or the currently selected project, use the
explicit selector `@current`:

```sh
node bin/aegis-principal.js grant PRINCIPAL_ID @current
node bin/aegis-principal.js ungrant PRINCIPAL_ID @current
```

This resolves the same current project context as the CLI. An explicit named
`default` project can be different from the legacy flat project. Bindings contain
canonical root, project name and storage root; renaming/moving a project therefore
requires an explicit new grant. No owners are manufactured for existing projects.

## Persisted identity format and serialization

`<AEGIS_ROOT>/operator-principals.json` is version 1, mode 0600. It contains a
monotonically increasing registry revision, principals (`principal_id`, separate
`display_name`), credentials (`credential_id`, `principal_id`, SHA-256 `digest`,
`revoked`), and owner grants (`project`, `principal_id`, `grant_id`, `granted_at`,
`active`). IDs are random UUIDs. Credentials are `op_` plus 32 random bytes encoded
as 64 lowercase hexadecimal characters. Display names never authenticate anyone.
There is no email/Git/process-user/shared-token identity inference.

Schema errors, duplicate credential identities/digests, unknown principal
references, missing state, unsafe file permissions, symlinks and authentication
failures deny protected writes. An empty owner list denies sign-off. Historical
records remain readable without the registry.

A mode-0600 exclusive-create lock `<registry>.lock` serializes provisioning,
credential authentication and protected appends. Lock order is registry then audit.
A rotation/revocation that completes before a write is admitted blocks that write;
a write that already holds the lock completes before revocation. Busy state fails
closed; retry the user action after the other local operation completes. Registry
updates use a mode-0600 temporary file and atomic rename. Locks are not silently
stolen: after a crashed process, an administrator must first establish that no
writer is active before removing the orphaned registry lock.

The registry is trusted local administrative configuration. Users who can replace
it can administer identities. Audit HMAC protection has the existing AuditLog key
trust model; this feature does not add an external identity provider or secure
keystore. Shared Dashboard authentication remains a separate outer boundary.

## Immutable evidence and replay

Audit events `OPERATOR_FEEDBACK_RECORDED` and `OWNER_SIGNOFF_RECORDED` carry a
version-1 `human_evidence` record. Both record project, execution, run ID when a
run exists, principal ID and historical metadata, bounded comment, server time,
a random record ID, and a canonical SHA-256 evidence digest. Existing AuditLog
HMAC chaining protects the entire event. Owner records additionally contain the
exact review assertion, target audit sequence, registry revision and the active
owner-grant snapshot observed at write time.

Only `recordHumanEvidence` can issue the private, single-use append admission.
`append` and `appendGuarded` reject both sensitive event names. The dedicated
append path checks that admission against the exact log/event/execution and builds
and validates the record against verified history while holding the audit lock.
Registry authentication and eligibility stay serialized throughout that operation.

Owner review targets reuse G5/G7-A canonical derivation. Feedback and owner events
are excluded from the operational target cursor, just as acceptance evidence is;
adding human commentary does not change the reviewed artifact or verification.
Operational changes still invalidate a stale review.

The additive `humanEvidence` projection contains validated feedback and owner
records with `authorityEffect: "none"`. Malformed evidence fails closed to empty
records and `integrity: "invalid"`; new human writes refuse such history. Replay
checks the historical audit prefix and captured eligibility, never current owner
configuration. Later revocation cannot erase or reinterpret an old valid record.
Old runs produce empty projections without migration.
