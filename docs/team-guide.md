# Manage the project inbox

Use this guide as an internal project member. Odin supplies the project roster. Bug Reporter controls website settings, collaborator sign-ins, report visibility and subscriptions. Start with [project and website setup](website-setup.md) if the project is missing.

## Invite a collaborator

1. Select the project. Open **Collaborator access**. Search by name and confirm the email address. If a person is missing or the address is wrong, correct the stakeholder record in Odin.
2. Check the person's report scope. The default covers reports they filed and reports they subscribe to. **Show all reports** exposes the public side of every report in the project, including screenshots, files and logs across all sites.
3. Choose **Email new key**. Verify the project and recipient, then select **Email key**. This sends an invitation through Odin.
4. Use **Refresh delivery**. A queued message is still pending. For a failed delivery, check the address and use **Retry email**. Issue a new key if the previous one expired or was redeemed.

The emailed key works once and expires after seven days. A collaborator can add another project through the project menu with **Add a project with a key**. A new key can also restore earlier grants in the same tenant. See [access and sessions](data-handling.md#access-and-sessions).

| Goal | Action | Result |
| --- | --- | --- |
| Include one collaborator on one report | On the report choose **Add subscriber** and select a project collaborator. | They can read, respond and reopen. Future team updates go to them. Adding them sends no invitation or earlier messages. |
| Stop subscriber copies | Choose **Remove** beside the subscriber. | Future copies stop. A person with all-report scope retains read access. |
| Narrow project visibility | Choose **Limit to own reports**. | Own and subscribed reports stay visible. |
| Cancel an outstanding invitation | Choose **Revoke key** on the unused key. | That key stops working. Existing sessions can remain active. |
| End project sign-ins | Choose **Revoke access**. | The service revokes that collaborator's keys and sessions for this project. Review their subscriptions and scope separately. |

A report can have up to 25 subscribers. The reporter already receives updates. Subscription alone does not provide a sign-in key.

## Triage a report

1. Open **Report inbox**. Use **Search**, **Status**, **Priority**, **Assignee**, **Kind**, **From** and **Through** as needed. Choose **Apply filters**.
2. Check **New report**, **New reply** and **New reopen** indicators. Opening details marks the activity you saw as read for you. Newer activity stays unread. Each member has a separate marker.
3. Compare **Annotated** and **Original capture**. Check **Console** for errors and truncation. Use **Pages** to reconstruct the path to the problem. An inbox bug may have only a description and files. For content reports, compare [the requested edits](page-edits.md#review-as-a-team-member).
4. Select **Edit report**. Choose a status, priority and internal assignee. Choose **Save changes**. If someone else changed the report, use **Load latest saved values** and review the changes first.

Use **New** for incoming reports, **Triaged** after review and **In progress** while someone works on the issue. **Reopened** flags a problem that returned. **Resolved** and **Closed** have different retention effects. Priorities are **Low**, **Normal**, **High** and **Urgent**. These are triage choices. The service does not impose a fixed sequence.

## Decide who should hear from you

| Action | Who sees it | Delivery |
| --- | --- | --- |
| **Internal → Add comment** | Internal project members. Review [integration sharing](data-handling.md#what-leaves-the-installation) before posting. | No reporter email. Ticket sync can copy the comment to Odin. |
| **Send update** | Anyone with report access can read the message in **Public**. | The reporter and each subscriber receive separate emails with the message, status, priority and report link. |
| Change priority, assignee or an active status | Report viewers see the saved fields. | A routine edit alone sends no reporter email. |
| Change status to **Resolved** or **Closed** in the inbox | The public timeline shows the status and any customer-facing comment. | Confirmation queues a notice to the reporter and each subscriber. |
| **Add information** as a reporter or subscriber | The public discussion includes the addition. | Optional assignee notifications depend on [Odin settings](../integrations/odin/README.md#assignee-emails). |

Use **Oldest first** to reconstruct a conversation and **Newest first** to check recent replies. The editor stores comments as Markdown. An email reply appears with **By email** when reply collection is enabled.

Use **Refresh delivery** on the report or open **Email log**. Search for the report reference or recipient. Check each recipient separately. If a delivery failed, retry that copy instead of sending the whole update again. Invitation history hides the key.

## Work on several reports

Select rows on the current page. The header checkbox covers that page only. Changing project, filters or page clears the selection.

- **Update selected** can change status, priority or assignment and add subscribers. Leave untouched fields at **Keep current**. Subscribers are added first. A bulk close or resolution can email them immediately. Check the shared comment against every report.
- **Send selected to FaultLine** creates a separate incident for each eligible report. Review the destination and count. Already linked reports are skipped.
- Inspect each result. Successful items stay saved if another item fails. Load fresh values for conflicts and choose **Retry failed reports** after reviewing them.

## Resolve, close and reopen

Use **Resolved** when the team needs to preserve the report for verification. Use **Closed** when the 90-day deletion period should start. Review the recipients, add an optional explanation and confirm **Resolve and notify** or **Close and notify**. Status changes imported from an Odin ticket do not send a reporter email.

Open **Closed reports** to check the deletion date and cleanup status. **Retry cleanup** can permanently remove eligible evidence. Verify the report ID and deadline first.

For a resolved or closed report, use **Reopen report** to record what still fails and attach new evidence. This changes the status to **Reopened** and cancels the deadline before deletion begins. Changing status through **Edit report** alone does not record a reopening reason.

## Coordinate with other systems

**Odin tickets.** When enabled, check the ticket state and any workflow notice on the report. A workflow can block a transition. Compare both systems before changing the status again. See [conflict handling](../integrations/odin/README.md#ticket-synchronization).

**FaultLine.** On the first manual send, check the repository and evidence before confirming **Create incident**. The normal result is a link, assignment to you and **In progress**. Automatic promotion preserves the assignee. Creating an incident does not itself start an investigation.

Reopening in Bug Reporter alone sends nothing to FaultLine. For a linked report, decide whether the earlier work still applies.

- **Reopen FaultLine incident** adds the waiting reasons and files to the existing incident.
- **Send as a new incident** creates a new investigation record with history, including **internal comments** and additions. The earlier incident stays available.

Check [transfer details and merge tracking](website-bug-reporter/faultline.md) before choosing. A merged fix does not establish that the website has deployed it.
