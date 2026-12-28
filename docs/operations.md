# Operate a reporting service

For the initial install follow [self-hosting](../deploy/README.md). For a server move use [Ubuntu](../deploy/ubuntu.md), [Azure](../deploy/azure.md) or [AWS](../deploy/aws.md). This guide covers configuration choices, checks after a change and recovery during normal use.

## Configuration reference

[server.js](../backend/src/server.js) reads the process environment at startup. The [example file](../backend/.env.example) lists the settings. Supply them through the service manager or start Node with `--env-file` as shown in the installation guide. `npm start` alone does not load that file.

| Setting | Behavior |
| --- | --- |
| `NODE_ENV`, `BUGREPORTER_FIXTURE_MODE` | Set production and false for live service. Fixture mode requires a nonproduction process on loopback. Keep fixture data and credentials separate. |
| `HOST`, `PORT` | Listener defaults to `127.0.0.1:4320`. Keep it behind the HTTPS proxy. |
| `BUGREPORTER_ORIGIN` | Public HTTPS origin used for sign-in, links and forwarding. Align it with the Odin callback, widget snippet and FaultLine source. The development default is loopback. |
| `BUGREPORTER_DATA_DIR` | Durable directory for [all stored data](data-model.md#directory-layout). Check the mount before startup. A missing mount can look like an empty installation. |
| `BUGREPORTER_STORAGE_KEY` | Optional base64 encoding of 32 bytes. If omitted, the service reads or creates `encryption.key` in the data directory. Keep the original key with its matching backup. |
| `BUGREPORTER_PROJECTS_FILE` | Optional path to [seed JSON](../backend/projects.example.json). After initial import, change sites and projects in the inbox. |
| `ODIN_URL`, `ODIN_CLIENT_ID`, `ODIN_CLIENT_SECRET` | Live [Odin registration](../integrations/odin/README.md#application-registration). Register the exact callback and allowlist. Odin also runs the mail worker. |
| `BUGREPORTER_ODIN_TICKET_SYNC` | Enable with `true` after provisioning ticket endpoints and `projects.write`. Review [mapping and conflict rules](../integrations/odin/README.md#ticket-synchronization). |
| `BUGREPORTER_ODIN_EMAIL_REPLIES` | Enable with `true` after configuring [inbound mail in Odin](../integrations/odin/README.md#email-replies). The collector polls each mapped project. |
| `BUGREPORTER_ODIN_ASSIGNEE_EMAILS` | Enable with `true` once Odin accepts addition and reopening notices. See [assignee emails](../integrations/odin/README.md#assignee-emails). |
| `FAULTLINE_ORIGIN` | Set the exact HTTPS Hub origin before [connecting a project](website-bug-reporter/faultline.md#setup). Automatic promotion is a separate per-project setting. |
| `BUGREPORTER_METADATA_RESPONSES_URL`, `BUGREPORTER_METADATA_API_KEY` | Set both or neither. The production endpoint needs HTTPS and a path ending in `/responses`. Enabling it can process existing descriptions in batches. Check [outbound data](data-handling.md#what-leaves-the-installation) first. |
| `BUGREPORTER_METADATA_MODEL`, `BUGREPORTER_METADATA_REASONING_EFFORT` | The implementation accepts only `gpt-5.6-luna` and `low`. Confirm endpoint compatibility before enabling. |
| `BUGREPORTER_MCP_CLIENT_REDIRECT_ORIGINS` | Comma-separated exact HTTPS origins without paths. Listing origins enables assistant access. |
| `BUGREPORTER_MCP_LOOPBACK_REDIRECTS` | Setting `true` also enables assistant access and permits local client redirects on variable ports. |
| `BUGREPORTER_MCP_EVENT_CALLBACK_HOSTS` | Optional allowlist of hostnames or wildcard subdomains. Without it, public HTTPS callbacks that pass validation and the signed challenge can qualify. See [MCP configuration](website-bug-reporter/mcp.md#configuration). |

Restart the service after environment changes. Project settings in the inbox apply without a restart. Leave optional settings unset in the demo unless a test specifically requires them. Fixture mode replaces Odin, but explicit metadata configuration can still make external requests.

## Check a running instance

From the service host, use the configured listener address. Repeat these checks through the public service origin after a proxy change.

```sh
curl -fsS http://127.0.0.1:4320/api/health
curl -fsS http://127.0.0.1:4320/api/config
```

Expect `{"ok":true}` and, for a live instance, `{"fixtureMode":false,"fixtureEnabled":false}`. The health route confirms that Express responds. It does not exercise storage, decryption, identity, mail or external integrations.

1. Sign in with a designated member. Verify the expected projects and open a known test report. Load the original image and a file.
2. Load a registered test site and verify the icon, handoff and editor. Send a synthetic report only where all recipients and connected systems are test targets.
3. Check the report reference, receipt state and any enabled integrations. Verify delivery in the receiving test system as well.
4. Check disk space and write permissions on the data volume. Monitor growth of `images/`, `attachments/`, converted documents and the SQLite WAL. Check service logs for repeated recovery or provider errors.

For the example systemd unit, use `systemctl status bugreporter` and `journalctl -u bugreporter -n 50 --no-pager` on the server. Review logs privately. Omit credentials, cookies, keys, report text and private URLs from support requests.

## Back up and restore

1. Record the release, service configuration, data path, key source and a known test report with evidence.
2. Drain traffic and stop the service so background jobs and uploads cannot change the backup mid-copy.
3. Capture the whole data directory, including SQLite sidecar files, images, uploads and derived documents. Protect the matching key, environment and release separately. Verify that the backup is readable before relying on it.
4. Restore into an isolated location with external delivery and public traffic blocked. Use a disposable copy for startup checks. Startup can run retention, resume queued work and initialize tables.
5. Follow the [restore drill](../deploy/ubuntu.md#restore-drill). Check SQLite integrity, counts, matching evidence and key availability. Compare with the recorded test report before switching traffic.
6. Run a single writer. For rollback after new writes, preserve the newer store and reconcile changes before restoring an older snapshot. See [rollback](../deploy/ubuntu.md#rollback).

## Troubleshooting

| Symptom | Check first | Next step |
| --- | --- | --- |
| No bug icon | Inspect script attributes, exact website origin, `/api/widget/status` and browser policy errors. | Confirm the site is on and both IDs match. See [installation checks](website-setup.md#check-the-installation). |
| Icon works but the editor fails | Request `/editor.js` and, for edits, `/content.js`. Confirm JavaScript is returned instead of inbox HTML. | Rebuild both clients before starting the service. Check proxy routing and cached versions. |
| Popup fails or no project appears | Check popup blocking, opener policy, callback URL, Odin application allowlist and project assignment. | Sign in again after correcting the mapping. For a collaborator, check key expiry and the email address. |
| Partial or blank screenshot | Check whether the source was a page render. Video and cross-origin frames may be absent. | Use a chosen screenshot when offered. For a tab capture, select the current tab. |
| Missing startup logs | Collection starts after enabling and resets on reload. | Enable reporting, reload once, reproduce and capture before navigating away. |
| Rejected submission or HTTP 413 | Inspect file types and sizes, image limits and proxy body limits. | Keep the original draft open. Check [evidence limits](limits.md) before retrying. |
| A report exists but no email arrived | Check **Email log**, recipient status, Odin mail worker and provider delivery. | Refresh queued deliveries. Retry the failed copy only. A stored report does not imply mailbox delivery. |
| Reply missing | Check Reply-To, sender address, subscription and the reply flags in both services. | Check [reply processing](../integrations/odin/README.md#email-replies). After a missing endpoint the collector waits 15 minutes before polling that project again. |
| Conversion failed | Check document status and format. | Download the original. Supply an unlocked, smaller copy if text extraction is needed. |
| A ticket is out of date | Check the workflow notice, application scope, membership and assignment. | Correct blocked transitions in Odin. Check [ticket rules](../integrations/odin/README.md#ticket-synchronization) before retrying. |
| A merged incident stays open | Verify the linked incident, outstanding reopenings and eligible merge. Check the metadata endpoint and key. | [Merge tracking](website-bug-reporter/faultline.md#merge-tracking) needs a generated fix message. Check retry status before creating another incident. |
| Assistant receives 404 or 401 | Check assistant enablement, proxy routing, consent and current membership. | A disabled MCP endpoint returns 404. Reconnect an expired or revoked grant through [assistant setup](website-bug-reporter/mcp.md#connecting-an-assistant). |
| Cleanup fails or evidence is missing | Check mount, free space, permissions, service errors and the matching backup. | Preserve the store before recovery. **Retry cleanup** deletes eligible data. It cannot restore a missing image. |
