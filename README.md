# Odin-BugReporter

By Matthew Bradford · [Apache-2.0](LICENSE)

Add a script to your website so testers can report a bug without leaving the page. They can annotate a screenshot, attach documents, propose text edits, and include console errors and the steps that led to the problem. Your team gets a self-hosted inbox with assignments, comments, and a history of each report.

The Node.js service serves the Vue inbox and the JavaScript widget. It stores reports in SQLite and evidence on disk. A live installation uses **Odin** for identity, project permissions, and email. **FaultLine** is optional. The local demo runs without either service, API keys, or a mail account.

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

An internal project member adds the website under **Project settings → Websites**. Each website has a canonical address, a site identifier, and optional additional addresses for other hostnames that serve it. An address can belong to only one website. Changes apply immediately; the service does not need a restart. Removing a website ends its reporter connections at once and keeps its reports.

Use **Copy code** in the website settings. Load the script before your application code. This example uses a reserved hostname and sample identifiers.

```html
<script
  src="https://reporter.example.test/widget.js"
  data-service="https://reporter.example.test"
  data-project="your-reporting-project"
  data-site="your-site"
  data-version="your-application-version"
></script>
```

To report on a website that belongs to a different Odin project, first set that project up in Bug Reporter:

1. An Odin tenant administrator adds the Odin project to the Bug Reporter OAuth application under **Integrations → OAuth applications → Edit projects**.
2. A member assigned to that Odin project signs in to Bug Reporter, opens the project menu, and chooses the project under **Set up an Odin project**. The reporting project's identifier is derived from the Odin project name.
3. They add its websites, and optionally connect FaultLine under **Project settings**. FaultLine's Odin ingestion source uses the Odin project and tenant IDs shown in the connection dialog.

To stop reporting on a website without touching its code, choose **Turn off** beside it under **Project settings → Websites**. The bug icon disappears from open pages within a minute, and the website takes no new reports or connections. Submitted reports stay available, and **Turn on** brings the icon back.

Project and site identifiers are public configuration. They grant no access. Use HTTPS in production. The host's Content Security Policy must allow the service for scripts and connections, and allow `data:` images used by the editor. A restrictive host policy that forbids injected styles needs a compatible integration policy. Browser or iframe capture restrictions still apply.

On desktop Chrome and Edge, capture uses the browser's permission picker. The user selects a browser tab; window and screen capture are rejected. The widget cannot identify another selected tab's URL, so users must select the page they are reporting. The saved page address and logs describe the host page.

Phones, iPads, desktop Safari, and Firefox have no tab capture, so the widget offers two choices instead. **Capture this page** re-renders what is on screen from the page's DOM. Cross-origin frames, video, and images the page cannot read come out blank, and a host Content Security Policy that blocks the render's resource fetches can leave images missing. **Use a screenshot** takes an image the tester picks, usually a native screenshot taken just before. Each report records which method produced its screenshot, and the inbox shows it. Reporting requires an HTTPS website.

## Data and limits

Connecting is remembered for the website across tabs and visits until 30 days pass without reporting activity or the tester signs out. Log collection starts only after reporting is enabled in a tab. While it is on, the tab also records the pages it visits on the website: full loads, reloads, back and forward, in-app route changes, and in-page links, up to the latest 200. The trail survives reloads in that tab, covers one website origin, and is cleared when reporting ends. Pages on other subdomains are not included. Enabled state survives reload in that tab; logs reset. Ending reporting clears the buffer. Background checks do not renew access. An unsent draft lasts only in the current page and supports manual retry with the same report identifier.

The buffer retains at most 5,000 records or 5 MiB of serialized UTF-8 JSON, evicting the oldest records. Values are serialized with bounded depth, size, and property count; getters are not executed. Oversized values, omitted getters, and depth limits are disclosed as shortened values. Groups, timers, counters, assertions, and console clear have recorded representations. This is application console instrumentation, not the complete DevTools transcript or a network recorder.

Attachments can be PDF, Word (.doc and .docx), Excel (.xlsx), PowerPoint (.pptx), or common image files, under 25 MB combined. Files in an email reply are limited to 10 MB in all, because Odin passes on no more. Bug Reporter converts PDF, .docx, .xlsx, and .pptx files to Markdown in the background, with a heading for each page, slide, or sheet. Screenshots and other images inside them are kept as separate files and linked from the Markdown where they appeared. Opening a document that has not been converted yet converts it then. Conversion runs one file at a time in a separate worker with a 256 MB heap and 30 seconds per file. It is stopped if it grows the service's memory by more than 768 MB, and it refuses files that expand past 64 MiB. A file is tried at most three times, even across restarts. It reads at most 200 pages, 300 slides, or 50 sheets (showing 2,000 rows each), extracts at most 100 images, and shortens Markdown longer than 1 million characters. It does not run macros, fetch linked files, or follow links. Images in Word headers and footers and in slide layouts and masters are not extracted yet. An image repeated across PDF pages is linked on its first page only. A picture reused on several slides is linked on each, but its details name the first slide. An SVG or EMF picture is noted rather than extracted, even when Office stored a PNG copy beside it. Word has no fixed pages, so Word images carry no page number, and a page break inside a paragraph appears after that paragraph. A password-protected, damaged, or oversized file is marked failed with the reason; its report and the other files are unaffected. Word 97-2003 files are kept but not converted. Excel and PowerPoint 97-2003 files and macro-enabled Office files are not accepted. Converted files follow the report's access rules and are deleted with it. FaultLine receives the original files as before, and Odin tickets receive only the types Odin accepts, so workbooks and presentations stay in Bug Reporter.

Each original or annotated PNG may be up to 20 MiB. The API accepts an 80 MiB JSON request envelope to accommodate both base64 images, logs, and annotations. Reports preserve the original screenshot, flattened annotated screenshot, and annotation metadata. Closed reports are deleted after 90 days; reopening cancels the deadline. Reporters and internal members can reopen a resolved or closed report with a reason and new files; reopening sends nothing to FaultLine by itself. For a report linked to FaultLine, an internal member then either reopens its FaultLine incident with the reason and files, or sends the report as a new incident with everything it holds, including additions and internal comments. See [FaultLine integration](docs/website-bug-reporter/faultline.md#send-as-a-new-incident). Resolved reports remain until closed.

## Assistant access

An assistant can file, track, and administer reports through MCP at `/mcp`, acting with the permissions of the person who connects it. It can read document attachments as Markdown and fetch the images extracted from them, and it can subscribe to signed event webhooks for new reports, status changes, and contributor replies. It is off unless configured. See [assistant access and events](docs/website-bug-reporter/mcp.md).

## Verification

After installing dependencies and building, install Playwright's Chromium browser on macOS or Linux. On Windows the widget tests use installed Google Chrome.

```sh
npm --prefix widget exec -- playwright install chromium
npm test
```

This runs the backend, widget, inbox, and Odin patch tests. For an additional Chrome check with synthetic data, run `node tools/document-acceptance.mjs`. It uploads Office and PDF documents through the inbox and reads them over MCP.

With the demo running, `node tools/mobile-acceptance.mjs pixel` tests mobile reporting in Chrome. To include the emulated iPhone and iPad, install WebKit with `npm --prefix widget exec -- playwright install webkit` and run `node tools/mobile-acceptance.mjs` without arguments.

The native capture checks, `node tools/native-acceptance.mjs` and `node tools/framework-acceptance.mjs`, need the running demo and a desktop session with browser screen capture permission. Set `ACCEPT_BROWSER=msedge` to use Edge for native capture.

## Reference

- [API and widget contract](docs/website-bug-reporter/api-contract.md)
- [Page text editing](docs/content-edit-mode/plan.md)
- [Odin integration and email](integrations/odin/README.md)
- [FaultLine incidents](docs/website-bug-reporter/faultline.md)
- [MCP and event delivery](docs/website-bug-reporter/mcp.md)
- [Design prototypes](docs/website-bug-reporter/README.md)

Copyright 2026 Matthew Bradford. Licensed under the [Apache License, Version 2.0](LICENSE).
