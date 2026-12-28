# Odin integration

For a live installation, use an Odin server that provides the Bug Reporter module, its OAuth consent screen, and the endpoints below. Look for `backend/src/modules/bug-reporter` in your Odin source. A generic OAuth server alone cannot supply project membership, collaborator access, or mail delivery.

The companion source in this directory documents an earlier integration. It predates inbound mail routing, reply templates, and collaborator attachment ownership. **Do not run `apply.mjs` over a current Odin installation.** If you only need to try Bug Reporter, use the [local demo](../../README.md#try-it-locally).

## Application registration

Register a confidential Odin application with:

- The exact callback `${BUGREPORTER_ORIGIN}/api/auth/odin/callback`.
- `projects.read` scope.
- An explicit allowlist of the Odin projects that may use the reporting service. Tenant administrators edit it under **Integrations → OAuth applications → Edit projects**. An allowlisted project that is not yet mapped appears to its assigned members under **Set up an Odin project** in the reporting inbox.
- The correct Odin tenant and current internal project memberships.

Odin consent is at `/app/oauth/authorize`. All internal project members qualify, including viewers. Tenant administrator authority alone does not substitute for project assignment. Reporting configuration maps both `odinProjectId` and `odinTenantId`; a project identifier from another tenant does not grant access. Project stakeholders remain account-free collaborators.

Keep the client secret and reporting-session grants on the reporting server. Browser responses expose only the service cookie or scoped widget handoff/token. Synthetic configuration examples are in `backend/.env.example` and `backend/projects.example.json`.

## Companion endpoints

All paths below start with `/api/v1/bug-reporter`.

| Route | Authority and result |
|---|---|
| `GET /consent-info` | Odin user session; validates the application and exact callback, then lists explicitly assigned allowlisted projects. |
| `GET /access` | Delegated OAuth bearer; returns internal identity, tenant, and explicitly assigned allowlisted projects. |
| `GET /projects/:projectId/members` | Delegated internal project member; returns current internal members. |
| `GET /projects/:projectId/collaborators` | Delegated internal project member; returns stakeholder identity and recorded email. |
| `GET /projects/:projectId/collaborators/:stakeholderId` | Delegated member or application credential; validates the application allowlist, tenant, project, and current stakeholder. |
| `POST /session` | Fresh authorization-code bearer plus confidential client credentials; establishes a reporting remembered-session grant. |
| `POST /session/refresh` | Confidential client credentials and reporting grant; checks current user/tenant/project access and issues a one-hour delegated bearer. |
| `POST /session/revoke` | Confidential client credentials and reporting grant; revokes that grant. |
| `POST /projects/:projectId/collaborators/:stakeholderId/key-deliveries/:keyId` | Scoped application OAuth bearer; resolves the recorded recipient and queues the fixed reporting-key email in Odin. |
| `GET /projects/:projectId/collaborators/:stakeholderId/key-deliveries/:keyId` | Same application/project/stakeholder checks; returns queued, sent, or failed delivery status without message contents. |
| `GET /projects/:projectId/tickets?reportIds=` | Application token with `projects.write`; returns the synchronized tickets' status, priority, assignee, title, version, and comment count. |
| `PUT /projects/:projectId/tickets/:reportId` | Same authority; creates the ticket for a report, or applies the fields Bug Reporter changed. |
| `GET /projects/:projectId/tickets/:reportId/comments` | Same authority; returns ticket comments as plain text with author IDs. |
| `POST /projects/:projectId/tickets/:reportId/comments` | Same authority; adds a comment written by a current project member. |
| `PUT /projects/:projectId/tickets/:reportId/files/:fileName` | Same authority; stores one attachment sent as raw bytes. |
| `GET /projects/:projectId/replies?limit=` | Application token with `projects.read`, same checks as `report-updates`; returns up to 10 pending email replies, oldest first. |
| `POST /projects/:projectId/replies/:replyId/outcome` | Same authority; records whether Bug Reporter added the reply, or why not. |

The new reporting grant supplements Odin's existing one-hour OAuth token. It has a distinct prefix that ordinary Odin bearer middleware rejects. Odin stores only its hash in the existing `platform_oauth_tokens` table under `bug_reporter_session`, tied to the application, tenant, and delegated user. Disabling the application or rotating/revoking its credentials also invalidates the stored grants through existing token revocation.

The grant expires after 30 days without activity. `activity: true` on refresh moves the deadline forward; a background refresh does not. An expired or revoked grant cannot renew. Both repository implementations conditionally update only a matching, unrevoked, unexpired reporting grant. MySQL performs the check/update in one statement. The reporting service independently enforces its own inactivity cutoff and encrypts its grant and delegated bearer at rest.

## Legacy companion source

For maintainers comparing an older Odin version, `node integrations/odin/apply.mjs /absolute/path/to/isolated/odin-checkout` modifies the supplied checkout. The script checks integration points, copies server code and tests, adds the consent view, and patches repositories. The `--refresh-only` option assumes routes and the consent screen are already registered. Review the changes in isolation. Run `node --test integrations/odin/test/apply.test.mjs` in Bug Reporter to exercise the patch checks against a temporary fixture.

### Legacy mail integration and migration

Key delivery uses Odin's existing `renderEmailFromTemplate`, `mail_queue`, and `processMailQueueBatch`. The reporter no longer installs Nodemailer or reads SMTP settings. The POST body permits only `key`, `expiresAt`, `reporterOrigin`, and `retryVersion`. Odin obtains the recipient from the stakeholder entry and permits only reporting origins present in the application's registered callback URLs. Client-supplied recipients, subjects, message bodies, and unrelated links are rejected.

The new `bug_reporter_mail_deliveries` table stores a target identifier, request hash, queue-row ID, and retry generation. Its target hashes the application, tenant, project, stakeholder, and reporting-key ID. Queue and registry writes share one transaction; an acknowledgement loss or concurrent enqueue cannot create a second queue job. Reusing a target for different key data returns a conflict. Explicit retry advances a generation and requeues the existing failed row; repeating that generation does not send again. Odin's existing opt-out and bounce policies remain in force.

Before restarting a staged Odin release, run from its backend directory using the same environment supplied to the Odin service:

```sh
node scripts/bug-reporter-migrate.mjs
```

The script checks the existing platform-delegation schema, initializes Odin's existing mail schema where needed, inserts the fixed `bug-reporter-key-v1` template if absent, and creates the delivery registry. It queues no email and prints no configuration values. It is copied by `apply.mjs`; no separate SQL file or reporter SMTP account is required. Back up the database before migrating. For current Odin installations follow that version's migration instructions.

Provider processing stays with Odin's existing mail worker; keep that worker configured and running. Pending and processing map to `queued`; only a confirmed sent queue row maps to `sent`. The reporter checks status on dashboard refresh and every 30 seconds. Unknown HTTP outcomes remain queued with a status-check message. This does not change the existing SMTP worker's provider-level acknowledgement semantics.

## Local browser integration harness

`backend/bug-reporter.fixture.mjs` runs actual Odin source with synthetic identities and repositories. Copy it into the isolated Odin checkout's `backend/test/` directory after applying the companion. Build that checkout's frontend, then run `node test/bug-reporter.fixture.mjs` from its backend directory. It binds to loopback port 4330 and writes synthetic application credentials to the checkout's `.local/odin-fixture.json`. Restarting this fixture creates a new in-memory application and invalidates earlier fixture logins.

Copy the generated file privately to `.local/odin-fixture.json` in this repository. From this repository's root, run each command in its own terminal.

```sh
node tools/odin-integration-server.mjs
node tools/odin-host-fixture.mjs
```

The reporter binds to port 4331 and the static host to port 4332. The Odin fixture exposes loopback-only `/fixture/process-mail`, which runs the actual queue worker with a synthetic provider, and `/fixture/mailbox`, which returns `{messages:[{to,subject,html}]}` for the private test harness. `/fixture/reset-delivery-blocks` clears only synthetic opt-out records. These routes exist only in the standalone fixture file and are never installed into the production router. `node tools/odin-acceptance.mjs` exercises actual OAuth consent, Odin-owned mail delivery, account-free collaborator access, native capture, and the inbox. It saves private browser state only under `.local/`.

Restart the reporting process without restarting Odin, then run `node tools/restart-check.mjs` to verify access and stored evidence. Finally, `node tools/revocation-acceptance.mjs` exercises the actual dashboard revocation; it intentionally invalidates the harness collaborator's saved login. Run the main acceptance script again to establish a new login if needed. Native capture checks require the separately running plain/framework fixtures and installed Chrome. All browser evidence goes under `output/playwright/`.

## Report status notifications

The companion now exposes project-scoped `report-updates/:notificationId` GET/POST routes. For a status notification, Bug Reporter supplies the recipient identity, report link and title, Resolved or Closed status, and optional customer-facing comment. Odin resolves the current assigned member or stakeholder email, checks the registered reporting origin, and queues the fixed `bug-reporter-update-v1` template. It shares the durable delivery registry and existing mail worker with invitation mail while using a separate target namespace. The request cannot supply an email address or arbitrary template.

The Odin mail worker needs the report update template for this endpoint.

Manual updates use `updateType: manual`, a required comment, and valid status/priority values. The v2 template includes those values and a report link. Automatic messages use `updateType: status` and remain restricted to Resolved/Closed. Requests without the new fields retain the v1 template and hash for pending older deliveries. The refresh-only installer and existing migration add the v2 template without changing v1 content.

## Assignee emails

When `BUGREPORTER_ODIN_ASSIGNEE_EMAILS=true`, Bug Reporter also uses `report-updates` to tell a bug's assignee that its reporter added information or reopened it. Before enabling this option, verify that Odin supports the following behavior.

- `updateType` also accepts `addition` and `reopening`.
- For those types, `reporterKind` is always `internal` and `reporterId` is the assignee's Odin user ID. The recipient is the assignee, resolved and checked for project assignment as for an internal reporter.
- Two more fields are accepted for those types only: `authorName`, the reporter's display name (up to 200 characters), and `fileCount`, the number of files they added (a non-negative integer).
- `comment` is the reporter's text, in Markdown, possibly empty when they added only files. `status` is the report's status, with Reopened sent as In progress, and `priority` is its priority.
- The email is addressed to the assignee. Suggested subjects are "New information on a bug assigned to you: {title}" for `addition` and "A bug assigned to you was reopened: {title}" for `reopening`. Suggested content: "{authorName} added information to a bug assigned to you" or "{authorName} reopened a bug assigned to you", then the report title, the comment, "{fileCount} files added" when there are any, and the report link.
- These emails get no reply address: a reply from the assignee is not information from the reporter.

The request hash, delivery registry, retries, and `GET` status route work as for other report updates.

## Email replies

Reporters can reply to receipts, status updates and team updates. Each subscriber receives an individual copy of future status and team updates. They can reply while subscribed. The `reporterKind` and `reporterId` in a reply identify that email's recipient. Bug Reporter checks current participation before adding the reply. When `MAIL_REPLY_DOMAIN` is set and `BUG_REPORTER_EMAIL_REPLIES=true`, Odin gives each report email a Reply-To of `bugreport+<token>@<MAIL_REPLY_DOMAIN>`. The token is random and stored with the report, the recipient identity and the recipient address from the `report-updates` request; a retry of the same notification reuses it. Sign-in key emails get no reply address.

Replies arrive through the existing SES, S3, and Lambda path, which routes them by address prefix. Odin accepts a reply only when all of these hold:

- The token exists, and From matches the address the email went to, which is still the recipient's email in Odin.
- SES spam and virus checks pass, SPF or DKIM passes, and DMARC does not fail.
- It is not an automatic reply, and its Message-ID is new.

Odin drops anything else without answering. It strips quoted history, caps the text at 10,000 characters, and keeps only files Bug Reporter accepts: at most 20, under 10 MB combined.

`GET /projects/:projectId/replies?limit=10` returns pending replies, oldest first. A page stops growing once it holds 20 MB of attachments but always has at least one reply:

```json
{"replies":[{"id":"<UUIDv4>","reportId":"...","reporterKind":"collaborator","reporterId":"...","receivedAt":"<ISO 8601>","text":"...","attachments":[{"name":"x.png","data":"<base64>"}]}]}
```

`POST /projects/:projectId/replies/:replyId/outcome` takes `{"outcome":"added"}` or `{"outcome":"rejected","reason":"report_deleted|addition_limit|reporter_mismatch|invalid"}`. Repeating an outcome returns 200, a different one returns 409, and an unknown reply returns 404. A settled reply leaves the list. For `report_deleted` and `addition_limit`, Odin emails the reporter that their reply could not be added. Odin deletes reply contents 30 days after settling and expires unsettled replies after 30 days.

Bug Reporter collects replies every minute when `BUGREPORTER_ODIN_EMAIL_REPLIES=true`. It records each outcome before reporting it, so a lost acknowledgement repeats the same answer, and it uses the reply ID as the addition's request ID, so a reply is never added twice.

## Ticket synchronization

With synchronization enabled, each new report gets an Odin ticket in the mapped project. The ticket is a `Ticket` item with category `defect`, and it reuses the report's UUID as its ID. That makes a retried create after a lost response safe without a separate link table. Collaborator reports record `reporter_external_id = bug-reporter:<stakeholder id>` and `external_review_state = pending`, following Odin's existing external intake. Internal reports use `not_external`. The description is written once, is capped at Odin's 5,000-character item limit, and ends with a link to the report.

| Bug Reporter | Odin |
|---|---|
| New | `new` |
| Triaged | `triage`; from Odin, `open` and `deferred` also map here |
| Reopened | Sent as New (`new`). Odin has no reopened status, so Bug Reporter keeps Reopened while the ticket stays `new` |
| In progress | `in_progress` |
| Resolved | `resolved` |
| Closed | `closed`; from Odin, `rejected` also maps here |
| Urgent, High, Normal, Low | Priority 1, 2, 4, 6. Odin's 3, 5, and 7 map to High, Normal, and Low. Severity is set once from priority. |

Status, priority, and assignee sync both ways. Bug Reporter keeps the last state both systems agreed on. It sends only the fields it changed, then adopts fields that only Odin changed. When both sides change the same field between syncs, Bug Reporter's value wins. Bug Reporter sets the ticket title when it creates the ticket and whenever the report's own title changes, such as when its generated title arrives. A rename made in Odin stays until the report's title changes again, and it does not rename the report. Internal comments sync both ways. Attachments go from Bug Reporter to Odin; files added to the ticket in Odin do not come back. Status changes that arrive from Odin do not email the reporter.

The routes write through Odin's project repository and publish live UI refresh events. A new ticket starts in the bound workflow's initial state. A status change follows the project's ticket workflow: the route finds the chain of allowed transitions, records each one in workflow history (so `workflow.transitioned` webhooks behave as they do for a person), and writes the final status once. Odin keeps status and assignee history at one-second precision, so the route waits until the ticket's last change is in an earlier second before writing either. A binding to an inactive workflow, or one that no longer supports tickets, returns 409 as it does in Odin. The route takes only transitions without approvals, role limits, or required fields. When the requested status cannot be reached that way, such as moving an in-progress ticket back to New, Odin keeps its status, the response reports `statusBlocked`, and Bug Reporter shows a notice instead of retrying. A change is attributed to the Bug Reporter member who made it when that person is a current project member; otherwise the revision actor is empty. Attachments need an Odin user as owner: the internal reporter, or else the administrator who registered the application. An assignee who is no longer a project member returns 409, and Bug Reporter shows that message on the report. A comment whose author left the project stays in Bug Reporter only; the rest of the report keeps syncing.

Attachments bypass Odin's global 1 MiB JSON limit by using raw request bodies of up to 26 MiB per file, room for one file near Bug Reporter's 25 MiB limit. Odin's configured virus scanner checks each file. Bug Reporter names each file `bug-reporter-<n>-<original name>`, so it cannot replace a file someone added in Odin. Re-sending an existing name is skipped.

### Enabling synchronization

1. Check that your Odin deployment exposes the ticket routes described above.
2. Grant `projects.write` to the Bug Reporter application. The Integrations screen shows scopes but cannot edit them, so a tenant administrator sends `PATCH /api/integrations/oauth-applications/:id` with `{"scopes":["projects.read","projects.write"],"expectedVersion":<current version>}`. Sign-in and access checks keep requesting `projects.read`; only synchronization requests `projects.write`.
3. Set `BUGREPORTER_ODIN_TICKET_SYNC=true` in the reporting service and restart it.

Reports are queued from the moment the reporter runtime is deployed, even before step 3, and are sent once synchronization is enabled. Reports created before that deployment are not synced.
