# How Odin-BugReporter works

A website loads a small script. The script collects evidence in the tester's browser. One Node.js service accepts the report, serves the inbox and coordinates delivery to other systems. The website needs no reporting backend.

Use the [data model](data-model.md) for storage and recovery, [data handling](data-handling.md) for access and disclosure, and the [API contract](website-bug-reporter/api-contract.md) for request bodies.

## Runtime boundaries

```mermaid
flowchart TD
  Host["Website and widget"] -->|Assets and reports| Proxy["HTTPS reverse proxy"]
  Inbox["Inbox and sign-in popup"] -->|Session and reports| Proxy
  Client["Optional MCP client"] -->|OAuth and MCP| Proxy
  Proxy --> Node["Node 24 and Express"]
  Node --> Store["Local storage"]
  Store --> DB["SQLite with WAL"]
  Store --> Files["Private files"]
  Node <-->|Bytes and results| Worker["Document worker"]
  Node --> External["Service integrations"]
  External --> Odin["Odin identity and mail"]
  External -.-> Tickets["Odin tickets"]
  External -.-> Hub["FaultLine"]
  External -.-> Metadata["Metadata API"]
  External -.-> Events["Webhooks"]
```

Solid arrows show local access and core service calls. Dashed arrows show optional deliveries. The Node process runs the integration jobs. It passes file bytes to the worker thread and writes the returned document and images to disk. The browser also visits Odin for member sign-in. In the [local demo](../README.md#try-it-locally), a fixture adapter supplies identities and a local directory receives mail.

Run **one service process per data directory**. The process owns its timers, job coordination and private files. A second instance would have independent workers and could process the same work. Keep SQLite and evidence on persistent local storage. Route the whole service origin through the proxy, including OAuth discovery, the popup, widget modules and inbox deep links. See [self-hosting](../deploy/README.md).

## Code map

| Component | Responsibility | Start here |
| --- | --- | --- |
| Bootstrap | Resolve paths and configuration, open storage, choose adapters, serve builds, schedule work and stop workers | [server.js](../backend/src/server.js) |
| HTTP application | Validate origins, sessions, roles, requests and evidence. Assemble report views and handle retention | [app.js](../backend/src/app.js) |
| Website widget | Read the script attributes, check site status and load the editor on demand | [widget.js](../widget/src/widget.js), [build](../widget/build.mjs) |
| Browser evidence | Record console calls and page visits, capture an image, flatten annotations and render page fallbacks | [collector](../widget/src/collector.js), [trail](../widget/src/trail.js), [capture](../widget/src/capture.js), [editor](../widget/src/editor.js), [render](../widget/src/render.js) |
| Page edits | Match elements, maintain a draft, render comparisons and submit a group of pages | [content](../widget/src/content.js), [model](../widget/src/content-model.js), [send](../widget/src/content-send.js), [validation](../backend/src/content-reports.js) |
| Vue inbox | Handle sign-in, project navigation, report lists and details, comments and project settings | [App.vue](../frontend/src/App.vue), [API client](../frontend/src/api.js), [navigation](../frontend/src/navigation.js) |
| Identity and mapping | Resolve Odin assignments and collaborators. Map tenant and project IDs to local projects and sites | [Odin adapter](../backend/src/adapters/odin.js), [registry](../backend/src/projects.js), [project routes](../backend/src/project-routes.js) |
| Persistence | Own transactions, selected encrypted fields, private evidence and derived documents | [store](../backend/src/store.js), [attachments](../backend/src/attachments.js), [documents](../backend/src/documents.js) |
| Assistant interface | Register clients, obtain consent, validate tools and route them to the application | [OAuth](../backend/src/mcp/oauth.js), [MCP server](../backend/src/mcp/server.js), [dispatcher](../backend/src/mcp/dispatch.js) |

The root [task runner](../tools/run.mjs) runs three independent npm packages. The backend build checks syntax. esbuild produces `widget.js`, `editor.js` and `content.js`. Vite builds the inbox. At startup the service checks for the built assets. Build before starting the service, even when testing with the Vite development server.

## How the widget gets access

The embedded widget runs in the website's origin. Its project and site identifiers are public. The inbox and popup run in the reporting service's origin. Only that origin needs the inbox cookie.

```mermaid
sequenceDiagram
  participant W as Website widget
  participant P as Service popup
  participant A as Reporting API
  participant O as Odin
  W->>A: Check site status with browser origin
  A-->>W: Return reporting and editing flags
  W->>P: Open connection with site and nonce
  P->>A: Sign in or reuse session
  A->>O: Check current access
  O-->>A: Return project access
  P->>A: Authorize with cookie and CSRF token
  A-->>P: Issue one time code
  P-->>W: Post code to exact website origin
  W->>A: Exchange code and nonce from that origin
  A-->>W: Return scoped bearer token
```

1. The service matches the exact origin against the project's registered site addresses. The widget checks status at load, on focus and every minute.
2. Members sign in through Odin. The service exchanges an authorization code using PKCE. Collaborators redeem a one-time key. The service checks access against Odin.
3. The popup requests a handoff bound to the session, project, site, origin and nonce. The code expires after one minute. The opener checks the message origin, source window, type and nonce.
4. The widget exchanges the code once. The resulting token authorizes widget operations and submission for that site. It cannot list the inbox or read stored evidence.
5. The website remembers the token across visits. Enabling reporting starts collection in that tab. Explicit activity renews access. Status polls do not.

The inbox uses an HttpOnly cookie and a CSRF token for authenticated writes. A collaborator can have several project sessions in one browser. The server selects the session for the requested project. See [access and session rules](data-handling.md#access-and-sessions).

## What a successful submission means

```mermaid
sequenceDiagram
  participant W as Widget
  participant A as API
  participant F as Evidence files
  participant D as SQLite
  participant O as Odin
  W->>A: Submit with client ID
  A->>D: Look up prior report
  alt Already stored
    A-->>W: Return saved ID and replay flag
  else New report
    A->>A: Validate site and evidence
    A->>F: Stage images and files
    A->>D: Commit report and jobs
    A-->>W: Return report reference
    A->>O: Process queued receipt
  end
```

Receipt delivery can start immediately after commit. The HTTP acknowledgment does not wait for delivery. If the network drops the response, the same identity can retry with the same `clientReportId`. The server returns the stored report without a second receipt. The [API walkthrough](api-walkthrough.md) exercises this case.

| Entry point | What changes in the write path |
| --- | --- |
| Website bug | The editor captures the page, freezes the evidence for that draft and submits the annotated image, original image, annotations, description and diagnostics. |
| Inbox **New bug** | The dashboard endpoint accepts a description and optional files. It needs no site or browser capture. |
| Page text edits | The client submits one content report per page. Each page has its own client ID. A shared `changeSetId` groups the reports. Text, target details and optional before/after images replace console evidence. |
| Assistant | Authorized tools dispatch application requests in process. They reuse project and report checks. Assistant reads leave the inbox activity marker alone. |

**Partial failure matters.** File writes and SQLite commits are separate operations. The service stages files before committing the rows and removes staged files on a handled failure. An abrupt exit between the operations can leave unreferenced files. Preserve both stores during recovery. See [storage and consistency](data-model.md#write-and-recovery-rules).

## Failure boundaries

- **Odin verification is synchronous.** A stored session identifies the caller. The adapter rechecks access before serving protected data. An expired login returns 401, lost permission returns 403 and an unavailable verifier returns 503. The server cannot use a fixture account as a fallback.
- **External delivery is asynchronous after submission.** A mail or integration outage can delay work after the report is safe. A manual FaultLine transfer is a separate request that waits for the Hub. Repeating a first transfer uses the same report identity.
- **A batch can partially succeed.** Bulk edits use one report at a time. Page edits also commit independently. Clients keep the IDs of confirmed reports and retry the remaining work.
- **Events follow commits.** SQLite triggers record report creation, status changes and collaborator replies. A worker matches subscriptions, rechecks access and signs deliveries. Recipients deduplicate retries by event ID. See [event delivery](website-bug-reporter/mcp.md#delivery).
- **Storage is local.** The synchronous database and filesystem share one host. Monitor free space and latency during large uploads and conversions. Moving to multiple writers would require coordination for jobs, evidence and cleanup.

## How changes propagate

The inbox requests a project list and then report details. The server filters by project, role and participation before returning evidence. A fresh report starts at version 1, status **New**, priority **Normal**. Editing status, priority or assignment compares the submitted version to the current row. A stale write returns `409 VERSION_CONFLICT`. Reload the current values before deciding which changes still apply.

A member's view marker is separate from the report version. A detail read in the inbox acknowledges activity through a specific stored time. Later activity stays unread. [Activity](../backend/src/report-activity.js) also computes message counts and sort keys. [Audience](../backend/src/report-audience.js) determines who participates and receives copies.

Background work runs inside the service. These intervals come from [server.js](../backend/src/server.js). They schedule checks. Backoff, provider availability and queued work affect completion time.

| Interval | Work | What to inspect |
| --- | --- | --- |
| 5 seconds | Generate optional title, summary, tags and category | [Metadata jobs](../backend/src/metadata.js) |
| 5 seconds | Deliver signed assistant events when enabled | [Subscriptions and delivery](../backend/src/mcp/events.js) |
| 10 seconds | Convert eligible documents, one worker at a time. A read can request conversion sooner. | [Document queue](../backend/src/documents.js) and [worker](../backend/src/documents/worker.js) |
| 10 seconds | Reconcile optional Odin tickets, fields, comments and supported files | [Ticket sync](../backend/src/odin-sync.js) |
| 30 seconds | Resume mail and refresh delivery state | [Report updates](../backend/src/report-updates.js) and [email log](../backend/src/email-log.js) |
| 60 seconds | Collect optional email replies from Odin | [Reply ingestion](../backend/src/email-replies.js) |
| 60 seconds | Process automatic promotions and check FaultLine resolution | [FaultLine](../backend/src/faultline.js) and [resolution](../backend/src/faultline-resolution.js) |
| 60 seconds | Recheck closed reports for deletion | [Retention](../backend/src/app.js) |

Startup also runs retention and starts mail, metadata and FaultLine recovery. On shutdown the server clears timers, closes the listener and stops workers before closing the store. The [operations guide](operations.md) explains how to distinguish storage, permission and delivery failures.
