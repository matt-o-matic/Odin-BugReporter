# Development and verification

Use Node.js 24.x and npm. The [root scripts](../package.json) call [tools/run.mjs](../tools/run.mjs). Each of [backend](../backend/package.json), [widget](../widget/package.json) and [frontend](../frontend/package.json) has its own dependencies and lockfile. Run the commands below from the repository root. In PowerShell use `npm.cmd` if script execution is restricted.

## Build and run

```sh
npm run bootstrap
npm run build
node docs/check-links.mjs
```

Bootstrap runs `npm ci` in each package. Keep development dependencies installed for builds. Rebuild after widget changes. Restart the backend after server changes. Vite reloads development inbox changes. The built inbox on port 4320 needs a new frontend build.

Use the [demo startup commands](../README.md#try-it-locally) with fixture mode enabled and no live integration settings. Keep a dedicated local data directory. Fixture setup supplies known accounts and local delivery. To repeat first-run setup use a new empty `BUGREPORTER_DATA_DIR` before startup.

| Local URL | Purpose |
| --- | --- |
| [127.0.0.1:4320](http://127.0.0.1:4320) | Built inbox, API, sign-in popup, assistant endpoint and widget assets |
| [127.0.0.1:4321](http://127.0.0.1:4321) | Vite inbox with an API proxy |
| [127.0.0.1:4322](http://127.0.0.1:4322) | Plain HTML site with intentional errors |
| [localhost:4323](http://localhost:4323) | Vue site on a different origin |

Use **Local synthetic test identities**. `member-a` manages Northline and Studio and can set up Harbor on a fresh database. `member-b` belongs to Northline. `collaborator-a` and `collaborator-b` are different Northline collaborators. `collaborator-c` is the Studio identity for the same person as `collaborator-a`. `outsider` has no assigned project. See [fixture definitions](../backend/src/fixtures.js).

## Run the checks

Install Playwright Chromium on macOS or Linux with `npm --prefix widget exec -- playwright install chromium`. Windows widget tests use installed Chrome. Run `npm test` for the backend, widget, frontend and Odin patch tests. Run `npm --prefix backend test` for the backend suite alone.

For focused checks, run the command in the table after building. Browser checks that name Chrome need it installed. Run checks one at a time. The content and document checks start their own local services. The mobile and native checks require the running demo.

| Journey | Expected result | Check |
| --- | --- | --- |
| Open the [documentation index](README.md) from the root README | Relative links resolve to tracked or new files with exact case and matching headings. | `node docs/check-links.mjs` after bootstrap |
| Submit an inbox bug as `member-a` | One report survives a replay and a stale edit returns 409. | [Run the API walkthrough](api-walkthrough.md#run-the-example) with the demo running |
| Add a project, rename it and configure a website | IDs stay stable across rename. Only registered, enabled origins can take new reports. | `node --test backend/test/projects.test.js backend/test/site-reporting.test.js` |
| Report from a phone | A rendered page and a chosen screenshot reach the inbox with their source recorded. | `node tools/mobile-acceptance.mjs pixel` in emulated Chrome |
| Capture the current desktop tab | Browser permission, annotation, persistence and retry work together. | `node tools/native-acceptance.mjs` in a desktop session with capture permission |
| Report from the Vue site | The framework host and reporting service complete the handoff across origins. | `node tools/framework-acceptance.mjs` with desktop capture permission |
| Edit a heading, title and FAQ | Two linked reports survive a lost acknowledgment. Published text replaces the matching local edit. | `node tools/content-acceptance.mjs` in headless Chrome |
| Attach Office and PDF files | The inbox and MCP can read converted text and images. An unrelated collaborator cannot. | `node tools/document-acceptance.mjs` in headless Chrome |
| Restore access and change report visibility | Existing grants restore across projects. Subscription and project-wide read access stay distinct. | `node --test backend/test/multi-project-access.test.js backend/test/report-audience.test.js` |
| Follow a report and check new replies | Participant additions, email replies and per-member activity markers remain consistent. | `node --test backend/test/additions.test.js backend/test/email-replies.test.js backend/test/report-activity.test.js` |
| Resolve, reopen or send another incident | The report retains its history and tracks the selected incident. | `node --test backend/test/faultline-resolution.test.js backend/test/reopened-incidents.test.js` |
| Read and update through an assistant | Member permissions, tool results, subscriptions and retries follow the MCP contract. | `node --test backend/test/mcp.test.js backend/test/mcp-events.test.js` |

For the iPhone and iPad profiles, install WebKit with `npm --prefix widget exec -- playwright install webkit`. Run `node tools/mobile-acceptance.mjs` without a profile. These checks emulate devices. Use a physical device to confirm platform permission prompts.

## Review a change

- For documentation, follow the changed instructions from the [index](README.md), run the link check and rerun any changed example. The checker uses the frontend Markdown parser. It checks local links and heading fragments. Review Mermaid diagrams in a compatible renderer and external URLs separately.
- For a package change, run the focused journey and `npm test`. Check both the response and what a second read returns. See the [architecture map](architecture.md#code-map) for related modules.
- Use synthetic files and fixture identities. Keep screenshots and traces under ignored `output/` and local data under `.local/`. Exclude browser sessions, keys, private evidence and output from commits.
- Fixture tests prove local behavior. For live integration changes use a dedicated test tenant, controlled mailboxes, a test repository and an isolated callback receiver. Check the destination independently. See [Odin](../integrations/odin/README.md), [FaultLine](website-bug-reporter/faultline.md#validation) and [assistant checks](website-bug-reporter/mcp.md#validation).
