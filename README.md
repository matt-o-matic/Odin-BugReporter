# Odin-BugReporter

By Matthew Bradford · [Apache-2.0](LICENSE)

Add a script to your website so testers can report a bug without leaving the page. They can annotate a screenshot, attach documents, propose text edits, and include console errors and the steps that led to the problem. Your team gets a self-hosted inbox with assignments, comments, and a history of each report.

The Node.js service serves the Vue inbox and the JavaScript widget. It stores reports in SQLite and evidence on disk. A live installation uses **Odin** for identity, project permissions, and email. **FaultLine** is optional. The local demo runs without either service, API keys, or a mail account.

## Documentation

Start with the [documentation index](docs/README.md) or choose a task.

| I want to | Guide |
| --- | --- |
| Capture a problem or follow a fix | [Report a bug](docs/reporting.md) |
| Suggest new wording across several pages | [Edit page text](docs/page-edits.md) |
| Add a site or invite testers | [Install the widget](docs/website-setup.md) · [Manage access and reports](docs/team-guide.md) |
| Understand the service | [Architecture and request flows](docs/architecture.md) · [Storage and recovery](docs/data-model.md) |
| Evaluate access and sharing | [Data handling](docs/data-handling.md) · [Evidence limits](docs/limits.md) |
| Run a server | [Self-hosting](deploy/README.md) · [Configuration and troubleshooting](docs/operations.md) |
| Develop or integrate | [Local API example](docs/api-walkthrough.md) · [Development and verification](docs/feature-map.md) |

## Try it locally

Use Node.js 24.x and npm. From a terminal on macOS or Linux, run

```sh
git clone https://github.com/matt-o-matic/Odin-BugReporter.git
cd Odin-BugReporter
npm run bootstrap
npm run build
BUGREPORTER_FIXTURE_MODE=true npm run dev
```

In PowerShell, use the same clone and build commands, then run

```powershell
$env:BUGREPORTER_FIXTURE_MODE = 'true'
npm.cmd run dev
```

1. Open the [inbox](http://127.0.0.1:4320), expand **Local synthetic test identities**, and choose `member-a`. Select **Northline**.
2. Open the [sample site](http://127.0.0.1:4322), click the bug icon, and choose **Connect and enable**. Use `member-a` if prompted, then choose **Connect website** in the popup. Reload the sample page to capture its intentional startup errors.
3. Open the bug menu again and start a report. In Chrome or Edge, share the current tab. Add a description, review the evidence, and send it. Open the report in the inbox.

The [health check](http://127.0.0.1:4320/api/health) should return `{"ok":true}`. The [inbox development server](http://127.0.0.1:4321) and [Vue demo site](http://localhost:4323) also run locally. Rebuild after editing widget code.

Press Ctrl+C to stop. Demo data persists in `.local/backend/` and simulated mail goes to `.local/backend/fixture-mail/`. Use a separate data directory for a live installation. Fixture mode exposes test identities to local users. Keep it on loopback and never proxy it to the internet.

## Set up your own server

For a new installation or a move from an existing server, follow the [Azure migration guide](deploy/azure.md) or the [AWS migration guide](deploy/aws.md). Both use one Ubuntu VM and a dedicated persistent disk. They cover the data transfer, DNS cutover, verification, and rollback.

Follow the [self-hosting guide](deploy/README.md) to configure HTTPS, storage, and an [Odin application](integrations/odin/README.md#application-registration). The [example environment](backend/.env.example) lists required settings and optional features. The [FaultLine guide](docs/website-bug-reporter/faultline.md#setup) covers forwarding reports to your Hub.

## Install on a website

Sign in with Odin. Select the project or choose **Set up an Odin project**. In **Project settings → Websites**, add the website and choose **Copy code**. Load the generated tag before application scripts. A typical tag looks like this.

```html
<script
  src="https://reporter.example.test/widget.js"
  data-service="https://reporter.example.test"
  data-project="your-reporting-project"
  data-site="your-site"
  data-version="your-application-version"
></script>
```

Use your service origin, reporting project ID, site ID and website release. Follow [website setup](docs/website-setup.md) for address aliases, browser policies, activation checks and page editing. Project and site IDs are public configuration. Testers still need an Odin assignment or a collaborator key.

## Data and limits

Enabling reporting collects console calls, page errors and recent navigation in that tab. Reports can expose page content without redaction. **Annotations leave the original image intact.** Review [what gets captured and shared](docs/data-handling.md) before inviting testers.

The widget retains up to 5,000 console records or 5 MiB and 200 recent page visits. Uploads accept up to 20 files under 25 MiB combined. See [evidence limits and document conversion](docs/limits.md) for supported types and capture limits.

Closed reports become eligible for deletion after 90 days. Resolved reports have no automatic deadline. See [follow-up and reopening](docs/reporting.md#follow-up) and [storage and retention](docs/data-model.md#closure-and-cleanup).

## Assistant access

An assistant can file, track, and administer reports through MCP at `/mcp`, acting with the permissions of the person who connects it. It can read document attachments as Markdown and fetch the images extracted from them, and it can subscribe to signed event webhooks for new reports, status changes, and contributor replies. It is off unless configured. See [assistant access and events](docs/website-bug-reporter/mcp.md).

## Verification

After installing dependencies and building, install Playwright's Chromium browser on macOS or Linux. On Windows the widget tests use installed Google Chrome.

```sh
npm --prefix widget exec -- playwright install chromium
npm test
```

This runs the backend, widget, inbox, and Odin patch tests. Run `node docs/check-links.mjs` to check documentation links. See the [feature map](docs/feature-map.md) for focused checks. For an additional Chrome check with synthetic data, run `node tools/document-acceptance.mjs`. It uploads Office and PDF documents through the inbox and reads them over MCP.

With the demo running, `node tools/mobile-acceptance.mjs pixel` tests mobile reporting in Chrome. To include the emulated iPhone and iPad, install WebKit with `npm --prefix widget exec -- playwright install webkit` and run `node tools/mobile-acceptance.mjs` without arguments.

The native capture checks, `node tools/native-acceptance.mjs` and `node tools/framework-acceptance.mjs`, need the running demo and a desktop session with browser screen capture permission. Set `ACCEPT_BROWSER=msedge` to use Edge for native capture.

## Reference

- [API and widget contract](docs/website-bug-reporter/api-contract.md)
- [Page text editing](docs/page-edits.md)
- [Odin integration and email](integrations/odin/README.md)
- [FaultLine incidents](docs/website-bug-reporter/faultline.md)
- [MCP and event delivery](docs/website-bug-reporter/mcp.md)
- [Design prototypes](docs/website-bug-reporter/README.md)

Copyright 2026 Matthew Bradford. Licensed under the [Apache License, Version 2.0](LICENSE).
