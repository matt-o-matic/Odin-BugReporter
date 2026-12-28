# Assistant access (MCP) and events

Bug Reporter exposes an MCP server at `/mcp` so an assistant can file, track, and administer bug reports as the person who connected it. The same server delivers signed [MCP Events](https://developers.openai.com/plugins/build/mcp-events) webhooks for new reports, status changes, and contributor replies.

The feature is off unless `BUGREPORTER_MCP_CLIENT_REDIRECT_ORIGINS` is set or `BUGREPORTER_MCP_LOOPBACK_REDIRECTS` is `true`. With it off, `/mcp`, `/oauth/*`, and the OAuth metadata routes return 404. Fixture mode turns it on for loopback clients and callbacks only.

## Identity and permissions

An assistant connection is bound to one person's Odin identity:

1. The assistant registers as a public OAuth client (`POST /oauth/register`). Its redirect URIs must be on an approved origin or, when loopback redirects are allowed, an `http://localhost`, `http://127.0.0.1`, or `http://[::1]` address, which is how Claude Code and Codex sign in. A loopback address matches its registration on any port, because these clients listen on whichever port is free (RFC 8252 §7.3); host, path, and query must still match. Other redirect URIs must match exactly. Every client is registered for the authorization-code flow with PKCE and no client secret; a requested secret-based method or extra grant type is replaced, and the response states what was registered. Refused registrations log only the redirect origins.
2. The person opens `/oauth/authorize`, which starts a separate Odin sign-in. The connection gets its own Odin delegated session, independent of the person's inbox session: signing out of the inbox does not end it, and disconnecting it does not sign the person out.
3. A consent page names the assistant, its return address, and the person, and lists what it can do. A loopback return address is shown as an application on this computer. Allow issues a single-use code bound by S256 PKCE.
4. The assistant exchanges the code at `/oauth/token` for a one-hour access token and a rotating 30-day refresh token. Presenting a rotated refresh token again revokes the whole connection.

A connection lasts as long as it is used. Every request renews its session, and every tool call also extends the Odin delegated session behind it, reads included; inbox and widget reads do not. After 30 days without requests, the connection expires. If Odin ends the delegated session anyway (it expired, was revoked, or the person left the tenant), the next call ends the connection and answers HTTP 401 with `WWW-Authenticate: Bearer error="invalid_token"`, so the client starts sign-in again rather than reporting `SESSION_EXPIRED` on every call.

Each tool call runs the inbox's own Express route in-process, with the connection's session in place of a cookie. The route's validation, project membership check, internal-member requirement, version checks, and side effects are therefore identical to the inbox, and Odin access is rechecked on every call. Removing someone from the Odin project ends the assistant's access on its next call, and an Odin outage returns `IDENTITY_UNAVAILABLE` rather than granting access. Only internal (Odin-member) identities can be linked; collaborators cannot.

People see and disconnect their own connections under **Project settings → Your assistant connections** (`GET`/`DELETE /api/assistant-connections`). `POST /oauth/revoke` with either token also ends the connection. Disconnecting revokes the Odin delegated session and deletes the connection's event subscriptions. Odin sessions created for consent requests that are never approved are ended after 10 minutes.

## Tool catalog

Every tool declares an input schema with `additionalProperties: false`; invalid arguments return a tool error `INVALID_ARGUMENTS` without calling the route. Route failures return `isError: true` with the inbox's error code, such as `PROJECT_ACCESS_DENIED`, `VERSION_CONFLICT`, or `REPORTING_DISABLED`.

| Tool | Route | Notes |
|---|---|---|
| `list_projects` | `GET /api/session` | Projects, role, websites with reporting state, and `availableToSetUp`: Odin projects the person can set up. No CSRF token or session data. |
| `set_up_project` | `POST /api/projects` | Sets up an Odin project from `availableToSetUp`, as **Add project** in the inbox. The project starts with no websites. |
| `get_project_settings` | `GET …/faultline` | Websites with install code; FaultLine connection and whether automatic sending is on (read-only). |
| `list_reports` | `GET …/reports` | Search, status, priority, assignee, `kind` (`bug` or `content`), date range, sort, `limit` 1–100, `offset`; returns `nextOffset`. Each report has its `kind`. Each report has `newActivity` for the linked person; `newActivity: true` lists only those. |
| `get_report` | `GET …/reports/:id` | Detail without logs; file metadata only, with the conversion status of document files; reporter additions, comments, reopenings, updates, FaultLine and Odin links. Comment text is Markdown. Includes `newActivity` (`kind`, `through`) for the linked person. A content report also has its page title, note, edits with their boxes, capture IDs and sizes without image data, and the other reports in its change set. |
| `get_report_logs` | `GET …/reports/:id` | Logs paged at up to 200 records. |
| `get_report_screenshot` | `GET …/image`, `…/original-image`, `…/content-images/:captureId/:side` | MCP image content. For a content report, `annotated` is the page after its edits and `original` the page before them; `captureId` picks a capture, and the newest is the default. |
| `get_report_attachment` | `GET …/attachments/:id` | Images as image content, other files as embedded resources; at most 10 MiB. |
| `get_report_attachment_markdown` | `GET …/attachments/:id/document`, `…/markdown` | A PDF, DOCX, XLSX, or PPTX file as Markdown, in parts of up to 100,000 characters (`offset`, `nextOffset`), with the images extracted from it and, for PDF, PowerPoint, and Excel, the page, slide, or sheet where each first appears. Word images have no page number. A file that could not be converted returns its status and reason, not an error. |
| `get_report_attachment_image` | `GET …/attachments/:id/images/:name` | One image extracted from a document, named as in its Markdown link: image content for PNG, JPEG, GIF, and WebP, otherwise an embedded resource. |
| `list_project_members` | `GET …/members` | Assignable internal members. |
| `create_report` | `POST …/dashboard-reports` | A new bug with a plain-text description, as **New bug** in the inbox. The linked person is its reporter. No screenshot, logs, page address, or files. Starts New and Normal. Returns `reportUrl` and `replayed`; an optional `requestId` makes retries safe. |
| `update_report` | `PATCH …/reports/:id` | Status, priority, assignee, with `version`. No reporter-facing comment field. |
| `close_report` | `PATCH …/reports/:id` | Status Closed. |
| `reopen_report` | `POST …/reopen` | Reason required, in Markdown; optional `requestId` makes retries safe. |
| `add_internal_comment` | `POST …/comments` | Internal, in Markdown; reporters never see it. |
| `acknowledge_report_activity` | `POST …/seen` | Marks the linked person's new activity on one report seen through `newActivity.through`, after it was shown to them. |
| `send_report_update` | `POST …/updates` | Public update in Markdown, with `version`, as **Send update** in the inbox. The reporter and subscribers see it and are each emailed it with the report's status and priority. An optional `requestId` makes retries safe. |
| `send_report_to_faultline` | `POST …/faultline` | One report, only when asked; repeat calls return the same incident. |
| `rename_project` | `PUT /api/projects/:projectId/name` | The name in Bug Reporter only. The project ID, install code, and Odin project name stay the same. |
| `save_website` | `PUT …/sites/:siteId` | Add or edit a website; new websites start with reporting on. |
| `set_website_reporting` | `PUT …/sites/:siteId/reporting` | The same setting as the inbox toggle. |
| `set_website_editing` | `PUT …/sites/:siteId/editing` | Page text editing for content change requests; off by default. The same setting as the inbox toggle. |
| `list_contributors` | `GET …/collaborators` | Odin stakeholders with key status and `reportScope`. |
| `set_contributor_report_access` | `PUT …/collaborators/:id/report-access` | `own` (their reports and subscriptions) or `all` (every report in the project, public side only). |
| `add_report_subscriber` | `POST …/reports/:id/subscribers` | The contributor gets the reporter's updates from then on and can respond like the reporter. Sends nothing by itself. |
| `remove_report_subscriber` | `DELETE …/reports/:id/subscribers/:contributorId` | |
| `send_contributor_key` | `POST …/collaborators/:id/keys` | Invite or renew: emails a new one-time key. The key is never returned. |
| `retry_contributor_key_email` | `POST …/keys/:id/retry` | Failed deliveries only. |
| `revoke_contributor_key` | `POST …/keys/:id/revoke` | |
| `remove_contributor_access` | `POST …/collaborators/:id/revoke-access` | Revokes keys and remembered logins; Odin membership is unchanged. |

`create_report` queues the standard receipt to the linked person, once per report, as **New bug** does. Resolving or closing a report queues the standard status email to the reporter and each subscriber, exactly as the inbox does, with no custom message. `send_report_update` emails its message to the reporter and each subscriber, once per call. Its description tells assistants to post progress worth telling the reporter and to keep working notes in internal comments. Sending a contributor key emails that contributor. Nothing else sends mail.

### New activity

Each internal member has their own new-activity state for each report, the same one the inbox shows: a new report, information the reporter added, or a reopening by someone else that they have not seen. Reading through the assistant never changes it, so background checks and sweeps leave everything new, and `list_reports` keeps its documented order. When the person asks for new activity and the assistant shows it to them, the assistant calls `acknowledge_report_activity` with the `newActivity.through` time from the read it showed. Stored activity times strictly increase within each report, so `through` is an exact point in that report's activity. Acknowledging marks activity seen up to that point only: activity that arrived after the read stays new, even within the same millisecond, a time that is not new activity on that report is refused with `ACTIVITY_NOT_FOUND`, and the state never moves back. Nothing is acknowledged unless the assistant calls the tool, so a failed or partial answer leaves the activity new. Acknowledging sends no email and does not change the report.

Deliberately not exposed: removing websites, editing the FaultLine connection or turning automatic sending on or off, bulk changes, retention cleanup, and the email log. The existing automatic-promotion setting is unchanged and stays under the inbox's control.

## Events

`server/discover` advertises `capabilities.events` and protocol `2026-07-28`, which ChatGPT's MCP Events and Claude Code use. The server serves both protocol eras on one endpoint. A request that declares `2026-07-28` in `_meta` (`io.modelcontextprotocol/protocolVersion`) or the `MCP-Protocol-Version` header is answered statelessly under that revision: every result carries `resultType: "complete"` and `_meta["io.modelcontextprotocol/serverInfo"]`, and `server/discover` and `tools/list` add `ttlMs: 300000` and `cacheScope: "private"`. A mismatched `MCP-Protocol-Version`, `Mcp-Method`, or `Mcp-Name` header returns 400 with `-32020`; missing mirrored headers are tolerated. An unsupported version returns 400 with `-32022` and the supported versions, and an unknown method returns 404 with `-32601`. A client that opens with `initialize` gets the legacy behavior, negotiated to `2025-11-25`, `2025-06-18`, or `2025-03-26`; `initialize` never answers with `2026-07-28`, since that revision has no handshake. `events/list` returns these definitions, each with `delivery: ["webhook"]`:

| Event | Fires when | Filter arguments | Payload `data` |
|---|---|---|---|
| `report.created` | A report is stored, from a website, the inbox, or `create_report`. A replayed submission does not fire again. | `projectId`, optional `siteId` | `projectId`, `siteId` (null for inbox reports), `reportId`, `reportUrl`, `source` (`website`, or `inbox` for the inbox and `create_report`), `status`, `priority` |
| `report.status_changed` | A report's status changes by any path: inbox, assistant, reopening, FaultLine, or Odin synchronization. Priority or assignee changes alone do not fire. | `projectId`, optional `siteId`, optional `statuses` | `projectId`, `siteId`, `reportId`, `reportUrl`, `previousStatus`, `status`, `reportVersion`, `changedByThisConnection` |
| `report.contributor_replied` | A collaborator who reported a bug or subscribes to it adds information or files, in the inbox or by replying to an email, or reopens it with an explanation after it was resolved or closed. Internal members' additions and reopenings do not fire. | `projectId`, optional `siteId` | `projectId`, `siteId`, `reportId`, `reportUrl`, `replyId`, `replyType` (`information_added` or `reopened`) |

Payloads hold identifiers and workflow fields only: no description, title, reason, reporter name or email, logs, files, or tokens. `reportUrl` opens the inbox and requires sign-in. `changedByThisConnection` lets the assistant ignore changes it made itself, so it does not react to its own edits.

Events are written by SQLite triggers in the same transaction as the report change, with a unique key per change (report creation, report version, or reopening ID). A change is recorded exactly once, whichever code path made it. Delivery only reads: it never changes reports, queues mail, or calls Odin beyond the access check.

### Subscriptions

`events/subscribe` takes `name`, `arguments`, `delivery: { mode: "webhook", url, secret }`, optional `ttlMs`, and `cursor`.

- The subscriber must be an internal member of `projectId`; `siteId` must exist in it (error `-32001` otherwise).
- ChatGPT supplies `url` when it subscribes. It must be HTTPS, at most 2,048 characters, with no credentials, fragment, whitespace, or private IP literal. Any public host is accepted unless `BUGREPORTER_MCP_EVENT_CALLBACK_HOSTS` restricts the hosts; the receiver must still pass the signed challenge. Refused callbacks log only their host. IPv6 destinations must be global unicast outside documentation, 6to4, and Teredo ranges. Delivery resolves the host at connection time and refuses loopback, private, link-local, shared, and reserved addresses, so a DNS change cannot redirect it inside the network. Redirects are not followed.
- `secret` must be `whsec_` plus 24–64 base64 bytes. It is stored encrypted with the storage key and never returned.
- Before storing a new subscription, or after its URL or secret changes, the server POSTs a signed `{type:"verification",challenge}` and requires a 2xx response echoing the challenge (`-32002` otherwise).
- The subscription ID is derived from the person, callback URL, event name, and arguments, so repeating a request refreshes the same subscription. Lifetime defaults to 1 day, with a minimum of 5 minutes and a maximum of 7 days; `refreshBefore` is the granted expiry. There is no replay: `cursor` is always null, and `truncated` is true when a cursor was supplied.
- `events/unsubscribe` with the same name, arguments, and URL removes it; only its owner can.
- Subscriptions are stored in SQLite and survive restarts. A subscription receives only events that happen after it was created.

### Delivery

Each delivery is one POST of `{eventId,name,timestamp,data,cursor:null}`, at most 256 KiB, with `Content-Type: application/json`, `webhook-id` (the `eventId`), `webhook-timestamp`, `webhook-signature` (Standard Webhooks `v1,` HMAC-SHA256), and `X-MCP-Subscription-Id`. The worker runs every 5 seconds.

- Before delivering, the server checks that the connection is live and the person is still an internal member of the project. Revoked access or a disconnected connection deletes the subscription. If Odin is unavailable, delivery waits a minute and tries again.
- A 2xx response completes the delivery. Network errors, timeouts (10 seconds), 408, 429, and 5xx retry with backoff from 30 seconds up to an hour, for 12 attempts. Redirects are not followed, and other 4xx responses drop the event. A retry keeps the same `eventId` and carries a fresh timestamp and signature, so receivers deduplicate on `webhook-id`.
- 410 deletes the subscription. 413 drops that event without retrying.
- Delivered events are kept for 7 days and then purged.

## Configuration

```sh
# Turns assistant access on. HTTPS origins allowed as OAuth redirect targets.
# ChatGPT's documented redirect URIs are both on https://chatgpt.com.
BUGREPORTER_MCP_CLIENT_REDIRECT_ORIGINS=https://chatgpt.com
# Also turns assistant access on. Allows http://localhost, http://127.0.0.1, and http://[::1]
# redirects on any port, for clients on the person's own computer such as Claude Code and Codex.
BUGREPORTER_MCP_LOOPBACK_REDIRECTS=true
# Optional. Restricts event webhooks to these host names or *.example.com patterns.
# BUGREPORTER_MCP_EVENT_CALLBACK_HOSTS=
```

ChatGPT's OAuth redirect is `https://chatgpt.com/connector_platform_oauth_redirect`, or `https://chatgpt.com/connector/oauth/{callback_id}` without issuer identification ([ChatGPT authentication](https://developers.openai.com/apps-sdk/build/auth)). Bug Reporter returns `iss` with the code. The service validates both lists at startup. No other secret is needed: tokens are random values stored as SHA-256 hashes, and webhook secrets are encrypted with the existing storage key.

## Connecting an assistant

Replace `reporter.example.test` below with your reporting hostname.

1. Add `https://reporter.example.test/mcp` as a remote MCP server in the assistant, with OAuth. In ChatGPT this is a developer-mode app with OAuth authentication and no client credentials entered, since it registers itself. In Claude Code or Codex, add it as an HTTP (streamable) server and sign in from the client; it opens the browser and receives the code on a local port. The assistant discovers `/.well-known/oauth-protected-resource/mcp` from the 401 response, then `/.well-known/oauth-authorization-server`, and registers itself.
2. The person who will own the connection signs in to Odin when prompted and approves the consent page. Use an account whose Odin project assignments match what the assistant should manage; the assistant gets exactly that access.
3. Ask the assistant to subscribe to an event for a project. Confirm that verification succeeds, then trigger a matching report in a test project and check that the delivery arrives with a valid signature.
4. Disconnect under **Project settings → Your assistant connections** or in the assistant.

## Validation

`backend/test/mcp.test.js`, `mcp-events.test.js`, and `site-reporting.test.js` cover OAuth registration, PKCE, consent, refresh rotation and reuse, revocation, the Odin sign-in path, protocol methods, every tool's access checks, pagination and filters, files and screenshots, version conflicts, filing a bug with one receipt on retry, idempotent reopen and FaultLine sending, website and contributor administration, event payloads and filters, deduplication, signatures (fixed Standard Webhooks example), verification, TTLs, invalid subscription requests, retries, 410 and 413, restarts, access removal, outages, expiry, and disconnection. All data is synthetic, and mail goes to an in-memory list.
