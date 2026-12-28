# Self-host Odin-BugReporter

Run one Node.js 24.x process behind an HTTPS reverse proxy. It serves the inbox, API, and widget from the same origin. Keep the database, files, and credentials outside the checkout. Use a working Odin installation with the Bug Reporter module and mail worker. For a demo without Odin, follow the [local quickstart](../README.md#try-it-locally).

For a cloud installation, start with [Azure Virtual Machines](azure.md) or [AWS EC2](aws.md). Each guide links to the [shared Ubuntu installation and migration steps](ubuntu.md). When moving an existing installation, restore its data and key **before starting the service**.

## 1. Build the application

From the repository root, install development dependencies as well as runtime packages. The build uses Vite and esbuild.

```sh
npm run bootstrap
npm run build
```

Keep the built `frontend/dist`, `widget/dist`, `backend/node_modules`, and source directories together. Set `NODE_ENV=production` for the service after the build.

## 2. Register the service in Odin

Choose the public HTTPS origin, for example `https://reporter.example.test`. Replace the example hostname everywhere, including in the proxy configuration. Register a confidential application in Odin with the exact callback `https://reporter.example.test/api/auth/odin/callback`, the `projects.read` scope, and an allowlist of eligible projects. Assign a member to one of those projects. Keep the client secret on the server.

See [Odin setup](../integrations/odin/README.md) for the required endpoints, email delivery, and optional write access. Leave ticket sync, email replies, and assignee emails off until the corresponding Odin features are available.

## 3. Configure the service

Copy [the environment template](../backend/.env.example) to a private file such as `/etc/bugreporter/service.env`. Restrict it to the account that loads it. Replace the example values.

| Setting | Value |
| --- | --- |
| `NODE_ENV`, `BUGREPORTER_FIXTURE_MODE` | `production` and `false` |
| `HOST`, `PORT` | `127.0.0.1` and `4320` for the included proxy |
| `BUGREPORTER_ORIGIN` | Exact public HTTPS origin without a trailing slash |
| `ODIN_URL` | Your Odin server's HTTPS origin |
| `ODIN_CLIENT_ID`, `ODIN_CLIENT_SECRET` | Values from the confidential application |
| `BUGREPORTER_DATA_DIR` | Private, persistent, writable directory such as `/var/lib/bugreporter` |

On first start, Bug Reporter generates a private `encryption.key` in the data directory unless you supply a base64-encoded 32-byte `BUGREPORTER_STORAGE_KEY`. Keep the key across upgrades and restores. Create an empty directory owned by the service account, with permissions `0700`. Keep it separate from demo data and from the web root.

You can create projects in the inbox. To seed them instead, copy [the project example](../backend/projects.example.json) outside the checkout, set real tenant and project IDs and exact website origins, then set `BUGREPORTER_PROJECTS_FILE` to its absolute path. The service imports the file only when the database has no projects.

## 4. Start and verify

From the repository root, as the service account, run

```sh
node --env-file=/etc/bugreporter/service.env backend/src/server.js
```

If your service manager already supplies the variables, use `npm start`. In another terminal check both endpoints.

```sh
curl -fsS http://127.0.0.1:4320/api/health
curl -fsS http://127.0.0.1:4320/api/config
```

Expect `ok` to be true and both fixture flags to be false. Keep the Node port private. Configure your proxy to preserve the host, forward the HTTPS scheme, and allow request bodies of at least 80 MiB. Route the entire origin, including `/.well-known/`, to the service.

The [systemd unit](bugreporter.service) assumes a `bugreporter` account, a checkout at `/opt/bugreporter/current`, and Node at `/opt/bugreporter/runtime/node/bin/node`. Adjust the paths for your installation. The example [HTTP](bugs-http.conf) and [HTTPS](bugs-https.conf) Apache hosts use an ACME webroot, a certificate, and the rewrite, headers, proxy, proxy_http, and SSL modules. The [renewal hook](reload-apache-after-renewal.sh) also needs your actual certificate path.

Check the public health endpoint, sign in with the assigned member, choose **Set up an Odin project**, and [register a test website](../README.md#install-on-a-website). Submit a report and verify the inbox and receipt. The widget can collect page content, logs, screenshots, and files without redaction. Review access and retention before inviting testers.

## Optional integrations and backups

- Set `FAULTLINE_ORIGIN` before [connecting a Hub](../docs/website-bug-reporter/faultline.md#setup). The default is a reserved example address.
- Configure [assistant access](../docs/website-bug-reporter/mcp.md) only for clients you intend to authorize. Metadata generation is optional and requires both a server-side key and a compatible Responses endpoint.
- Stop writes before taking a consistent backup of the data directory, including SQLite and its WAL, images, attachments, and the storage key. If the key is managed separately, back it up separately. Test restores in isolation. Before upgrading, keep the previous release and a matching backup together.
