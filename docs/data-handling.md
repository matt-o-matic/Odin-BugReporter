# Access, evidence and data sharing

Review this guide before you install the widget or invite testers. The service can capture visible content and diagnostic data **without automatic redaction**. Use synthetic data for a first report. Decide which pages, users and integrations can handle the evidence before enabling reporting.

## Access and sessions

| Person or client | Can read | Can change |
| --- | --- | --- |
| Internal Odin project member | All reports, evidence, internal comments, delivery history and settings for assigned projects | Triage, comment, notify, reopen, manage access and sites, configure forwarding |
| Collaborator with default scope | Own and subscribed reports, evidence and public discussion | Submit, add information and reopen reports they filed or subscribe to |
| Collaborator with all-report scope | Public side of every report across the project's websites, including files and logs | Same actions as default scope. Participation is still required to respond. |
| Embedded widget | Site availability and its own connection state. A successful submission returns a report reference. | Submit to the authorized site, refresh activity or sign out |
| Connected assistant | Data exposed by tools with the connecting member's current permissions | Supported member actions, including actions that send email or evidence |

An internal member who filed the report can add information as its reporter. Other members can use **Send update** or an internal comment. A subscriber is a project collaborator added to one report. Subscribing grants participation and future update emails. See [managing access](team-guide.md#invite-a-collaborator).

- **Inbox.** Odin controls assignments and project eligibility. The browser holds an HttpOnly cookie. Server sessions expire after 30 days without activity. Signing out ends the browser's inbox sessions and invalidates dependent widget access.
- **Collaborator.** An unused key lasts seven days. A redeemed grant can outlast a browser session. A fresh key can restore existing, unrevoked grants for the same recorded email in the same tenant, subject to current Odin membership. The browser holds up to 20 sessions. Older grants without recorded recipient addresses cannot link.
- **Website.** A token in local storage is available to scripts on that origin. Session storage provides a fallback and holds the tab's enabled state. The token requires the issuing session and expires after 30 days of inactivity. Widget sign-out targets that connection. Sign out of the inbox separately on a shared computer.
- **Assistant.** Only an internal member can consent. The delegated session is independent of inbox sign-out. Assistant requests renew access, including reads. Review and disconnect individual clients under **Project settings → Your assistant connections**. See [MCP permissions](website-bug-reporter/mcp.md#identity-and-permissions).

**Offboarding requires more than a sign-out.** Check the person's Odin assignment, collaborator keys, report scope, subscriptions and assistant grants as applicable. Revoking collaborator access ends the project's remembered logins and keys. It preserves scope and subscription records. Remove unwanted subscriptions separately to stop future update copies.

## What the browser collects

| Data | When and where | Review before sending |
| --- | --- | --- |
| Console and page errors | In memory after reporting starts in the tab. Reload resets the log. The collector bounds object depth and size, skips getters and drops older entries. | Inspect console arguments, exception text and stack traces. These can include identifiers and application data. |
| Page trail | The tab records full loads, reloads, in-app navigation, history and fragment changes on the same origin. It survives reloads until reporting ends. | Check URLs, query strings, page titles and referrers. A referrer may name another origin. |
| Browser and page details | A bug snapshot includes the current URL, app version when supplied, viewport, browser and device details, and capture method. | Confirm that the image matches the host page. The browser can let you select a different tab. |
| Images and annotations | The widget submits the original and the flattened screenshot with editable mark data. | **Drawing over text does not hide the original.** Remove sensitive content from the page before capture or use an inbox bug without a capture. |
| Page edits | Local storage holds the text draft and mode. IndexedDB holds comparison images and files. Sent edits can remain visible locally. | Review before/after text, surrounding content, markup, selectors, source hints and URLs. The content report omits the bug console and trail. |
| Files and comments | Original files, rich descriptions, Markdown comments and email replies become part of the report. | Check file metadata, hidden sheets, embedded pictures, quoted replies and signatures. Conversion can expose text separately from the original. |

Other scripts on a host website share its origin. The widget's shadow tree isolates presentation. Only embed the widget on sites you trust with the tester's local data. For tab storage and clearing behavior, see [reporting](reporting.md) and [page edits](page-edits.md).

## What leaves the installation

| Destination | Trigger and data |
| --- | --- |
| Odin identity and mail | Member access checks, project and collaborator lookups, invitations, receipts, status notices and public updates. Messages can include report titles, text and links. Odin handles delivery. Optional replies bring text and files back. |
| [Odin tickets](../integrations/odin/README.md#ticket-synchronization) | When enabled, ticket creation sends a description and link. Status, priority, assignee and **internal comments** sync both ways. Supported original and reopening files go to Odin. Addition files stay out of ticket sync. |
| [FaultLine](website-bug-reporter/faultline.md#data-and-authorization) | Manual or automatic transfer sends report evidence and original attachments. A reopening can add reasons and files. Sending a reopened report as a new incident can include additions, email replies, **internal comments** and document text. |
| [Metadata service](../backend/src/metadata.js) | When configured, title generation sends the description. For a content report this can include the requested edits. [Merged-fix messages](../backend/src/faultline-resolution.js) also send pull request details and a fix summary. Requests set `store: false`. Review the provider's own retention terms. |
| [Assistants and events](website-bug-reporter/mcp.md#events) | Authorized tools can retrieve report text, screenshots and attachments. Webhook payloads carry identifiers, report links and workflow fields. A callback recipient needs separate authorization to fetch evidence. |

An **Internal** comment is hidden from collaborators in Bug Reporter. Check the destinations above before including sensitive details. A link in email or an event still requires permission to open the report.

## Storage protection and retention

The service seals selected values using a 32-byte storage key. These include session identities, pending key payloads, mail content, FaultLine credentials and webhook signing secrets. Stored login and widget tokens use hashes. The email log substitutes a placeholder for the one-time key.

Report text, logs, image JSON, original files and converted documents remain readable to a process with storage access. Restrict access to the service account. Protect disks, backups, proxy logs and exported evidence. Keep the key available to the restore process. The fixture outbox can contain usable synthetic keys.

Only **Closed** starts the 90-day cleanup clock. **Resolved** can remain indefinitely. Adding information does not extend a deadline. Reopen before cleanup begins if the team needs to continue work. For separate histories and external copies see [closure and cleanup](data-model.md#closure-and-cleanup).
