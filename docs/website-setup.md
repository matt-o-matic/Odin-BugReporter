# Connect a project and install the widget

You need a running [reporting service](../deploy/README.md), an internal Odin project assignment and permission to change the target website. For a local example with a preconfigured site, use the [demo](../README.md#try-it-locally).

## Map the project

1. Have an Odin tenant administrator open **Integrations → OAuth applications → Edit projects** for the reporting application. Add the intended project to its allowlist.
2. Verify that the account performing setup belongs to that project. Tenant administration alone does not grant project access.
3. Sign in to Bug Reporter with Odin. Open the project menu. Under **Set up an Odin project**, select the project and confirm **Set up project**. If it already appears in the main project list, select it there.
4. Open **Project settings**. If needed, use **Rename project** to change the local name. The reporting project ID, Odin project name and installed snippets stay the same.

The reporting project ID is derived from the name at setup. Use the value in the generated snippet. The Odin tenant and project IDs identify the upstream project for integrations.

## Register each website

Select **Websites → Add website**. Complete the fields and choose **Save website**.

| Field | Example | Rule |
| --- | --- | --- |
| Website address | `https://shop.example.test` | Enter the origin only. Omit paths, credentials, queries and fragments. Use HTTPS except for local loopback testing. |
| Site identifier | `storefront-prod` | Use 1 to 64 lowercase letters, digits and hyphens. Start and end with a letter or digit. The ID stays fixed after creation. |
| Additional addresses | `https://www.example.test` | Add up to ten exact origins, one per line. Use aliases for other addresses serving the same site. |

An origin belongs to one website across the installation. An alternate subdomain or nondefault port is a different origin. The browser keeps access and page history separate for each origin. Use separate site IDs for staging and production if you need independent switches. Use separate projects if different people should see the reports.

## Add the script

Choose **Copy code** beside the website. Add the snippet once to the shared HTML template before application scripts. Replace the version placeholder with the site's release identifier. This example uses reserved hostnames.

```html
<script
  src="https://reporter.example.test/widget.js"
  data-service="https://reporter.example.test"
  data-project="storefront"
  data-site="storefront-prod"
  data-version="2026.12.1"
></script>
```

- `src` loads the classic script. The widget reads `document.currentScript` and uses the first valid installation on a page. Keep the attributes with that tag.
- `data-service` names the reporting service origin. It defaults to the script origin. Keep the widget, its modules and the API on the service origin.
- `data-project` and `data-site` must match the saved IDs. These public identifiers confer no access. Do not include invitation keys or integration credentials.
- `data-version` is optional. Change it on each release. Reports can then identify the host build and the [page editor](page-edits.md#manage-saved-edits) can reconcile sent changes.

### Browser and proxy requirements

Permit the reporting origin for scripts and connections in the host's Content Security Policy. Allow the editor's `data:` images. Test injected styles, dynamically loaded `editor.js` and `content.js`, and any resources required to render page captures. Check policy violations on a staging site before changing the production policy.

The sign-in window must be able to contact its opener. Test popup rules, cross-origin opener policies and any frame restrictions. Native capture needs a secure context, an explicit user action and browser permission. A framed application can have additional display-capture restrictions.

The reporting service handles cross-origin widget requests for configured origins. Preserve the browser's `Origin` header. Keep the inbox and its cookies on the reporting origin. Proxy the entire origin and allow at least 80 MiB per request. See [the handoff sequence](architecture.md#how-the-widget-gets-access).

## Check the installation

Use a test project with synthetic data and controlled delivery. A real submission can send email, create an Odin ticket or forward evidence to FaultLine.

1. Load the host page. Confirm that `widget.js` loads and the bug icon appears.
2. In the browser's network panel inspect `GET /api/widget/status?projectId=storefront&siteId=storefront-prod` using your IDs. Expect `reportingEnabled: true`. The request needs the actual website origin. Opening the API URL in a new tab is a different request.
3. Follow [the reporting steps](reporting.md#connect-to-a-website). Enable reporting, reload and navigate to a second page. Submit a synthetic example.
4. Open the returned reference. Verify the project, URL, version, screenshot and page trail. Confirm the expected receipt in the test destination.
5. Repeat on any aliases and test a phone capture if the site serves mobile users.

## Control reporting and editing

| Action in **Project settings → Websites** | Effect |
| --- | --- |
| **Turn off** | The API refuses new site connections and submissions immediately. Open pages normally hide the icon on focus or within a minute. Existing connections and reports remain. Inbox submissions still work. |
| **Turn on** | The installed script can show the icon again. No website release is needed. |
| **Turn on editing** | Adds page text editing on eligible devices while reporting is on. Editing starts off for new sites. |
| **Turn off editing** | Blocks new content reports. Regular bug reporting can continue. |
| **Edit** | Change the canonical origin or aliases. Register a replacement address before switching traffic, then test from that address. |
| **Remove** | Ends connections for that site. Stored reports remain. Remove the script from the website as a separate step. |

For a temporary pause use **Turn off**. If the icon fails to return, see [troubleshooting](operations.md#troubleshooting).
