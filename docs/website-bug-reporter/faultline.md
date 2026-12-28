# FaultLine integration

Internal project members can send a submitted report to FaultLine from its detail screen or select several reports in the inbox and choose **Send selected to FaultLine**. Every report gets its own incident, including reports with identical descriptions. A successful send becomes a link to that incident. Repeating a send returns the same incident, including after a lost response. External testers cannot configure the connection or manually promote reports.

## Bulk actions and automatic promotion

The inbox selection applies to the visible page. Changing the project, page, or filters clears it. **Update selected** changes status, priority, or assignee using each report's current version, and can add project collaborators as subscribers to every selected report. Subscribers are added before the other changes, so a bulk resolve or close emails them too. A collaborator who reported one of the bugs is skipped on that report. Closing or resolving reports follows the existing reporter-email behavior. Bulk actions show each result; successful items are removed from the selection, and failed items can be retried. Version conflicts require loading and reviewing the latest values.

In **Project settings**, choose **Edit automatic promotion** to send new reports automatically. It defaults to off and applies only to reports created while enabled, including website and dashboard submissions. Existing reports are not backfilled. Each automatic send preserves the assignee. Reports are saved before transfer; an unavailable FaultLine service does not prevent submission. Pending sends survive a restart and retry with backoff. Turning the setting off pauses pending automatic sends; turning it on resumes them. A send already accepted by FaultLine cannot be recalled.

Bulk and automatic promotion use the project's connected repository and include the same evidence as an individual send. Combining incidents remains an explicit action in FaultLine.

## Reopened reports

The reporter, a current subscriber or an internal project member can reopen a resolved or closed report from its detail screen. **Reopen report** asks what still goes wrong, usually refined reproduction steps, and accepts screenshots and files under the same limits as a new bug. The report's status becomes **Reopened**, which the default date sort prioritizes within each activity group, and its reopen history shows the reason, author, and files. The Closed reports screen's **Reopen** action opens the same dialog.

Reopening sends nothing to FaultLine. When the report is linked to an incident, an internal member chooses one of two actions in the report's FaultLine section while the report is open. Each reopening goes one way only, and the section shows where it went. Both actions assign the report to the member and set it to In progress, as a first send does. Reopening through **Edit report** without a reason changes only the status. A report reopened before it was ever sent carries its reopenings to its incident after the first send.

Releases before October 13, 2026 sent each reopening to the incident as soon as the report was reopened. No member chose that, so while such a report is open, the section still offers **Send as a new incident**.

### Reopen FaultLine incident

The reasons and files of the waiting reopenings are added to the existing incident as separate evidence bundles, and a closed incident reopens. FaultLine does not start a run; start one from the incident when ready. Runs started after a reopening read its text before the original description and its images before the original screenshots, with the newest reopening first.

Merge tracking pauses until FaultLine holds the reopening. After that, only a merge from a run started after the newest reopening closes the report again, so the earlier fix cannot close it a second time.

### Send as a new incident

The earlier incident is left as it is, and the report goes to FaultLine as a new incident through the existing report endpoint. It goes under a new FaultLine report ID, the report's ID followed by `-2`, `-3`, and so on, so FaultLine opens a separate incident. Sending again after a lost reply reuses the number and gets the same incident back. The section links to the new incident and lists the earlier ones. The new incident carries everything the bug holds at that moment:

- The description starts with a note naming the earlier incident, then the history after the original report, newest first: reopenings, the reporter's additions (including email replies), the team's updates, and internal comments. The original description follows, within FaultLine's 20,000 characters.
- The evidence has the same report details as a first send (screenshots, annotations, console logs, page details, generated summary), plus `reopenedFrom` (the earlier incident), `history` (every entry in full), `files` (every file on the report, where it came from, and whether it was sent), and `documents` (the text of converted PDF and Office files, up to 4 MiB). Documents not converted yet are converted first, for up to 20 seconds in all.
- FaultLine takes up to 20 files under 25 MiB in all. Files added since the bug was last resolved or closed go first, newest first, then the files submitted with the original report, then the files in between, newest first. Identical files go once. Files that do not fit are listed in `files` with `sent: false`.

Merge tracking, and the reopenings of any later **Reopen FaultLine incident**, follow the new incident. If a reopening is still on its way to the earlier incident, the send waits for it.

## Setup

Set `FAULTLINE_ORIGIN` to your Hub's HTTPS origin in the Bug Reporter environment and restart Bug Reporter. The default is a reserved example address.

1. Open the project in Bug Reporter and choose **FaultLine connection**. Copy the Odin tenant and project IDs.
2. In FaultLine, open **Settings → Odin ingestion → Add Odin project**. Enter those IDs, select an existing repository, and set the reporting origin to the exact value of `BUGREPORTER_ORIGIN` on your server.
3. Copy the connection details shown after saving. Paste them into Bug Reporter and select **Verify and connect**.
4. Open a report, select **Send to FaultLine**, and review the transfer before creating the incident.

FaultLine administrators can change the repository, disable intake, or replace the key. Changing the Odin identity requires a new source. Replacing a key requires reconnecting Bug Reporter.

## Merge tracking

A successful transfer records the incident link. Bug Reporter polls FaultLine for a qualifying merge. It checks the active source, report and incident identifiers, and the GitHub pull request URL. A merge confirms a code change. Verify deployment separately.

**Automatic closure requires the [metadata endpoint and key](../operations.md#configuration-reference).** The service sends the report description, pull request details and available fix summary to that endpoint. It needs a valid customer-facing explanation before it can close the report automatically. The closure and notification queue entry commit together. The email includes the explanation and pull request link.

An unavailable provider, missing configuration or invalid response leaves the report open for another attempt. The [resolution worker](../../backend/src/faultline-resolution.js) retries with delays up to one hour. Check the linked incident and service configuration before attempting another transfer. A member can still triage the report manually.

## Data and authorization

The hub owns the project-to-repository mapping. Incoming reports cannot supply checkout paths, test commands, or a destination repository. No Device code, installer, or agent protocol changes are involved.

The service key is scoped to a FaultLine tenant and Odin project. FaultLine stores its SHA-256 hash; Bug Reporter stores the key encrypted with its existing storage key. The browser receives the key only during setup. Requests use HTTPS and reject redirects. `FAULTLINE_ORIGIN` controls the permitted server, defaulting to `https://faultline.example.test`.

The transfer includes description, priority, capture time, reporter metadata, page details, screenshots, annotations, logs, truncation notices, and the original submission attachments. Attachments travel in `evidence.attachments` with file name, media type, size, SHA-256, and base64 contents. The Hub lists them under the report on the incident's Evidence tab. Reports created from the dashboard have no screenshot fields. The first transfer omits internal comments. Sending a reopened report as a new incident includes them. The hub stores the complete JSON evidence bundle as an authenticated incident artifact, subject to its configured detailed-record retention. This action creates an incident for triage; it does not directly start an investigation.

The hub retains the report-to-incident receipt so retries cannot create another occurrence.

## Customer invitation

Invitation emails link to the configured website being tested. Testers open that site, click the bug icon, choose **Connect and enable**, enter their one-time key in the access window, and return to the website to report issues. Bug Reporter also shows an **Open website** link and remains available for reviewing submitted reports. Unused keys still expire in seven days; reporting access expires after 30 days of inactivity.

## Validation

In a test project, forward a sample report and open its incident link. Check the project, repository, and evidence. Repeating the same send should return the existing incident.
