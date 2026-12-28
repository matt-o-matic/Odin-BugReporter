# Odin-BugReporter documentation

[Run the local demo](../README.md#try-it-locally) to file a synthetic report without a live Odin installation. For a live service, first [register the application in Odin](../integrations/odin/README.md#application-registration) and [set up the server](../deploy/README.md).

## Use the product

| Task | Read |
| --- | --- |
| Capture a bug on a desktop or phone, annotate it and add files | [Report a bug](reporting.md) |
| Reply to the team, add information or reopen an issue | [Follow a fix](reporting.md#follow-up) |
| Preview wording, compare before and after, and send a request for several pages | [Page text editing](page-edits.md) |
| Register a website, install a snippet or pause reporting | [Website setup](website-setup.md) |
| Invite a collaborator, control visibility or subscribe someone to one report | [Project access](team-guide.md#invite-a-collaborator) |
| Assign work, notify reporters, make bulk changes or close reports | [Team inbox](team-guide.md#triage-a-report) |

## Understand the system

1. [Architecture](architecture.md) maps the runtime, code, sign-in, submissions and background jobs.
2. [Storage and recovery](data-model.md) connects database records to evidence files, retry behavior and cleanup.
3. [Data handling](data-handling.md) explains permissions, browser storage and which integrations receive which data.
4. [Evidence and limits](limits.md) covers request sizes, console capture and document conversion.

## Run and maintain a server

- [Self-hosting](../deploy/README.md) covers the service account, build, HTTPS and Odin requirements.
- [Ubuntu](../deploy/ubuntu.md), [Azure](../deploy/azure.md) and [AWS](../deploy/aws.md) cover deployment, migration and rollback.
- [Operations](operations.md) lists configuration settings, verification steps, backups and [troubleshooting](operations.md#troubleshooting).

## Develop and integrate

| Interface | Reference |
| --- | --- |
| Local development and regression checks | [Feature map and test commands](feature-map.md) |
| HTTP clients | [Runnable example](api-walkthrough.md) and [API and widget contract](website-bug-reporter/api-contract.md) |
| Odin | [Identity, delivery, replies and ticket synchronization](../integrations/odin/README.md) |
| FaultLine | [Incident transfer, reopening and merge tracking](website-bug-reporter/faultline.md) |
| Assistants | [MCP tools, consent and signed webhooks](website-bug-reporter/mcp.md) |

The [design prototypes](website-bug-reporter/README.md) and [original page editing plan](content-edit-mode/plan.md) document earlier design work. For the current interface, start with the task guides above.
