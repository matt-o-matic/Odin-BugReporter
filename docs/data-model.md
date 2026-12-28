# Storage, relationships and recovery

The service keeps SQLite rows and private files in `BUGREPORTER_DATA_DIR`. The default for development is `.local/backend/` under the checkout. In production use a separate, persistent directory. Never serve it as static content.

## Directory layout

```text
reporter.sqlite                  Database
reporter.sqlite-wal              Committed changes awaiting checkpoint, when present
reporter.sqlite-shm              SQLite shared memory, when present
encryption.key                   Generated key when no external key is configured
images/<report-id>.json          Encoded screenshots and content captures
attachments/<attachment-id>      Uploaded bytes
attachments/documents/<attachment-id>/
  document.md                    Converted text and front matter
  images/<name>                  Extracted images
fixture-mail/                    Local demo outbox only
```

[openStore](../backend/src/store.js) enables WAL, foreign keys and a five-second busy timeout. Synchronous transactions use `BEGIN IMMEDIATE`. Modules initialize their tables and apply schema updates at startup. Keep a pre-upgrade copy of the **entire** store and its key. Running an older binary against a newer schema may be unsafe.

## Logical relationships

This diagram shows ownership. Some links use application identifiers or JSON fields. Check the linked modules for the exact SQLite constraints.

```mermaid
flowchart TD
  O["Odin tenant and project"] --> P["Reporting project"]
  P --> S["Sites and exact origins"]
  P --> R["Reports"]
  P --> K["Collaborator keys and scope"]
  R --> E["Evidence"]
  R --> H["Discussion"]
  R --> V["Subscribers and views"]
  R --> J["Integration jobs"]
  E --> I["Captures and logs"]
  E --> F["Attachments"]
  H --> A["Additions and reopenings"]
  H --> C["Comments and updates"]
  A --> F
  F --> D["Text and images"]
```

The project identifier survives a rename. A site is identified by project and site ID. A report retains its captured site and URL after a site is removed. Inbox bugs have no site capture. For page edits, the server finds related reports in the same project by `changeSetId` and filters them for the viewer.

## Where to trace a record

| Records | Meaning and ownership |
| --- | --- |
| [projects, sites](../backend/src/projects.js) | A local project maps to an Odin tenant and project pair. The registry owns display names, exact addresses, aliases and per-site flags. Seed data loads only into an empty project registry. |
| [sessions, oauth, handoffs, widget_tokens, collaborator_keys](../backend/src/store.js) | Sessions hold sealed identity data and activity. Widget credentials reference their issuing session. A collaborator session refers to its grant key. Short-lived OAuth and handoff records support sign-in. |
| [reports](../backend/src/app.js) | The primary ID identifies a stored report. Separate columns hold project, typed reporter, client ID, timestamps, version, status, priority, assignee and cleanup state. JSON holds the description, reporter snapshot, evidence details and kind-specific fields. A missing kind means bug. |
| [comments, report_reopenings, report_additions](../backend/src/store.js) | Internal comments, reasons for reopen and participant follow-ups have independent IDs. The public timeline combines reopenings and additions with team updates. |
| [report_updates](../backend/src/report-updates.js), [email_log](../backend/src/email-log.js), [email_replies](../backend/src/email-replies.js) | Update rows track delivery and retries. The log records outbound messages by project. Reply outcomes let the collector settle a message with Odin after a retry. |
| [collaborator_settings, report_subscribers](../backend/src/report-audience.js), [report_views, report_view_baseline](../backend/src/report-activity.js) | Project read scope, individual report participation and per-member read progress are independent. |
| [attachments](../backend/src/attachments.js), [attachment_documents](../backend/src/documents.js) | File rows include names, media types, order, size and digest. Optional addition and reopening IDs place files in the timeline. Conversion state and output metadata belong to the attachment. |
| [metadata_jobs](../backend/src/metadata.js) | Optional report metadata, job state, attempts and next eligible time. A failed job leaves the original description available. |
| [odin_tickets, odin_comments, odin_files](../backend/src/odin-sync.js) | Last agreed ticket state and progress for individual comments and files. The ticket uses the report UUID. |
| [faultline_connections, faultline_reports, faultline_promotions, faultline_incidents](../backend/src/faultline.js), [faultline_sync, faultline_reopenings](../backend/src/faultline-resolution.js) | Project connection, active and earlier incidents, queued transfers, resolution checks and reopening delivery. |
| [mcp_clients, mcp_requests, mcp_grants, mcp_codes, mcp_tokens](../backend/src/mcp/oauth.js) | Assistant registration, pending consent, grants and access or refresh credentials. |
| [mcp_events, mcp_subscriptions, mcp_deliveries, mcp_writes](../backend/src/mcp/events.js) | Events, callback subscriptions, per-recipient attempts and the grant responsible for a write. |

## Write and recovery rules

| Situation | What survives and how to recover |
| --- | --- |
| A submission times out | The unique tuple is project, reporter ID, reporter kind and client report ID. Repeat the same submission as the same person. A replay returns the original ID. A new client ID can create a duplicate. |
| Two people edit the same report | The update checks the saved version. On conflict, read the new values before retrying. An addition or view marker does not increment that version. |
| A follow-up times out | Preserve the UUID used for that addition, reopening or manual update. Retry the same operation and body. A version number alone does not identify a send. |
| The process exits while saving evidence | The service writes temporary files and renames them before the database commit. Compare the restored file set with stored IDs. Investigate unmatched files before removing anything. |
| A document worker stops | The queue records attempts before conversion. An ordinary restart preserves attempts and retry delays. Check the original attachment and the conversion status independently. |
| Delivery fails after commit | The report stays in the inbox. Check the specific mail, ticket or incident state. Recreating the report can duplicate external work. |

## Closure and cleanup

**Resolved** has no automatic deletion deadline. **Closed** records a closure time. Keeping the same Closed status preserves that time. Leaving Closed clears it. A later closure starts a new 90-day period.

The sweep runs at startup and once per minute. For an eligible report the service rechecks the status and time, then commits a `deleting` claim. Reopening is blocked during that claim. Cleanup removes derived documents, attachments and image JSON before deleting the report row. Foreign key cascades remove dependent rows. A failed pass can leave `failed` or `deleting` state. The next sweep rechecks eligibility.

The [Closed reports view](team-guide.md#resolve-close-and-reopen) shows the deadline and lets a member retry eligible cleanup. A retry can finish deletion immediately. Report-linked mail history follows the report. Invitation history is separate. The reply collector removes settled outcomes after 30 days and unsettled outcomes after 60 days. Assistant delivery records have their own [event lifecycle](website-bug-reporter/mcp.md#delivery).

Backups, downloaded files, delivered messages, Odin tickets and FaultLine incidents have their own retention rules. See [backup and restore](operations.md#back-up-and-restore) before moving or replacing storage.
