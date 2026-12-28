# Create and read a report through the local API

This example uses Node.js 24 and the [local demo](../README.md#try-it-locally). It signs in as a synthetic member, submits an inbox bug twice with the same client ID, reads the saved report and checks a version conflict. Each full run creates one synthetic report in **Northline**.

Run this only against a fresh local demo with no external integrations. The example checks both fixture flags before it signs in. The development login is unavailable on live servers. For an assistant integration use [MCP and OAuth](website-bug-reporter/mcp.md).

## Run the example

Keep the demo running. Save this block as `.local/report-example.mjs` under the checkout. Run `node .local/report-example.mjs` from the repository root.

```js
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

const origin = 'http://127.0.0.1:4320'
let cookie, csrf
async function request(path, method = 'GET', body, expected = 200) {
  const headers = { Origin: origin }
  if (cookie) headers.Cookie = cookie
  if (body) headers['Content-Type'] = 'application/json'
  if (csrf && method !== 'GET') headers['X-CSRF-Token'] = csrf
  const response = await fetch(origin + path, {
    method, headers, redirect: 'error', body: JSON.stringify(body)
  })
  const result = await response.json()
  assert.equal(response.status, expected, path + ' ' + (result.error?.code ?? response.status))
  const issued = response.headers.getSetCookie()[0]
  if (issued) cookie = issued.split(';')[0]
  return result
}

const config = await request('/api/config')
assert.ok(config.fixtureMode && config.fixtureEnabled, 'Local fixture mode required')
await request('/api/dev/login', 'POST', { identityId: 'member-a' })
const session = await request('/api/session')
csrf = session.csrfToken
assert.ok(session.projects.some(p => p.id === 'project-a' && p.role === 'internal'))

const base = '/api/projects/project-a'
const draft = { clientReportId: randomUUID(), description: 'Demo subtotal stays at $18 after a quantity change.' }
const first = await request(base + '/dashboard-reports', 'POST', draft, 201)
const retry = await request(base + '/dashboard-reports', 'POST', draft)
assert.equal(first.replayed, false)
assert.equal(retry.replayed, true)
assert.equal(retry.report.id, first.report.id)

const path = base + '/reports/' + first.report.id
const { report } = await request(path)
assert.equal(report.description, draft.description)
assert.equal(report.status, 'New')
const patch = { version: report.version, priority: 'High' }
await request(path, 'PATCH', patch)
const stale = await request(path, 'PATCH', patch, 409)
assert.equal(stale.error.code, 'VERSION_CONFLICT')
const current = (await request(path)).report
assert.equal(current.priority, 'High')
assert.equal(current.version, report.version + 1)
console.log(current.id, current.status, current.priority, current.version, stale.error.code)
await request('/api/logout', 'POST', {})
```

The output should be a report UUID followed by `New High 2 VERSION_CONFLICT`. Open the inbox as `member-a` and compare the reference, description and priority. The replay should leave one report with that ID. A fresh run generates a different client ID.

## Choose the right request

| Task | Request | Important condition |
| --- | --- | --- |
| Check the instance | `GET /api/health` and `GET /api/config` | Both fixture flags must be false outside the demo. |
| Find your projects | `GET /api/session` | Use the reporting project ID from the session. Keep cookies and CSRF tokens private. |
| Find matching reports | `GET /api/projects/project-a/reports?search=subtotal&limit=25&offset=0` | The list is filtered for the caller. Use `total` and advance the offset for later pages. |
| File without a capture | `POST /api/projects/project-a/dashboard-reports` | Inbox session and CSRF. Reuse the client report ID only for the same logical submission. |
| File a website bug or a content report | `POST /api/projects/project-a/reports` | Use the installed widget to supply the origin, site, scoped credential and evidence. |
| Read evidence | `GET /api/projects/project-a/reports/{id}` | Follow returned image and file URLs with authorized access. An inbox bug has no automatic screenshot. |
| Update triage fields | `PATCH /api/projects/project-a/reports/{id}` | Send the latest version. Changing to Resolved or Closed queues mail. |

Most errors carry `error.code` and `error.message`. On 401 reconnect. On 403 check the origin, session, project role and CSRF header. A 404 can mean the caller cannot see the report. On 409 inspect the code before retrying. A proxy may reject a large request before it reaches the JSON API.

Continue with the [full request and response contract](website-bug-reporter/api-contract.md) or the [submission sequence](architecture.md#what-a-successful-submission-means).
