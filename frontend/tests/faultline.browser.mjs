import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { createApp } from '../../backend/src/app.js';
import { fixtureAdapter } from '../../backend/src/fixtures.js';
const { chromium } = createRequire(new URL('../../widget/package.json', import.meta.url))('playwright');
const origin = 'http://127.0.0.1:4328', directory = mkdtempSync(join(tmpdir(), 'reporter-faultline-'));
const adapter = fixtureAdapter(); let merged = false, now = Date.now(); const mail = [];
// The receipt every new report sends is not part of what this test checks.
const sent = () => mail.filter(item => !/We received your bug report/.test(item.comment));
const service = createApp({ directory, fixture: true, adapter, origin, clock: () => now, frontendDirectory: resolve('frontend/dist'), mailer: { async send(value) { mail.push(value); } },
  metadataConfig: { endpoint: 'https://synthetic.example/responses', apiKey: 'fixture-only' },
  metadataFetch: async () => Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ message: 'The import now preserves the workbook selection when validation fails.' }) }] }] }),
  faultlineFetch: async (url, init) => {
    if (init.method === 'POST') return Response.json({ incidentId: 'inc_fixture' });
    if (String(url).endsWith('/resolution')) return Response.json({ reportId: String(url).split('/').at(-2), incidentId: 'inc_fixture', merged,
      ...(merged ? { mergeId: 'https://github.com/acme/site/pull/1', pullRequest: { url: 'https://github.com/acme/site/pull/1', title: 'Preserve workbook selection' }, fixSummary: 'Preserve the selection on validation failure.' } : {}) });
    return Response.json({ ...adapter.projectReference('project-a'), reporterOrigin: origin, repositorySlug: 'acme/site' });
  },
});
const server = service.app.listen(4328, '127.0.0.1'); await new Promise(r => server.once('listening', r));
const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.request.post(origin+'/api/dev/login',{data:{identityId:'member-a'}});
  const session = await (await context.request.get(origin+'/api/session')).json();
  const headers = { Origin: origin, 'X-CSRF-Token':session.csrfToken };
  await context.request.put(origin+'/api/projects/project-a/faultline',{headers,data:{origin:'https://faultline.example.test',organizationId:'org_fixture',sourceId:'odin_fixture',token:'a'.repeat(43)}});
  const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9uoAAAAASUVORK5CYII=';
  const created=await context.request.post(origin+'/api/projects/project-a/reports',{headers,data:{clientReportId:'merge-browser',siteId:'site-a',capturedAt:new Date().toISOString(),description:'Import loses the workbook selection',screenshot:png,originalScreenshot:png,annotations:[],logs:[],completeness:{bytes:0,droppedEntries:0,shortenedValues:0},environment:{pageUrl:'http://127.0.0.1:4322/import'}}});
  assert.equal(created.status(),201); const {report}=await created.json();
  const page=await context.newPage(), errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(origin+'/?projectId=project-a&reportId='+report.id);
  await page.getByRole('button',{name:'Send to FaultLine',exact:true}).click();
  const dialog=page.getByRole('dialog');
  await dialog.getByText('Alex Morgan',{exact:true}).waitFor();await dialog.getByText('In progress',{exact:true}).waitFor();
  await page.setViewportSize({width:390,height:844}); assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await dialog.getByRole('button',{name:'Create incident',exact:true}).click();
  await page.getByText('Sent to FaultLine. Assigned to you and marked In progress.',{exact:true}).waitFor();
  assert.equal(await page.locator('.properties dl').first().innerText(),'Status\nIn progress\nPriority\nNormal\nAssignee\nAlex Morgan');
  await service.resumeFaultline();assert.equal(sent().length,0);
  merged=true;now+=60000;await service.resumeFaultline();await service.resumeMail();
  await page.reload();await page.getByText(/preserves the workbook selection/).waitFor();
  assert.equal(await page.locator('.thread article.update').count(),2);
  assert.equal(await page.locator('.properties dl').first().innerText(),'Status\nClosed\nPriority\nNormal\nAssignee\nAlex Morgan');
  await page.setViewportSize({width:1440,height:900});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.reload();await page.getByText(/preserves the workbook selection/).waitFor();assert.equal(await page.locator('.thread article.update').count(),2);
  assert.equal(sent().length,1);assert.equal(sent()[0].status,'Closed');assert.deepEqual(errors,[]);
  console.log('PASS: desktop/portrait handoff review, immediate assignee/status, merge-only closure, public fix explanation, single email and reload persistence. Synthetic Hub, Luna and mail.');
} finally { await browser.close();await service.stopFaultline();await new Promise(r=>server.close(r));service.close();rmSync(directory,{recursive:true,force:true}); }
