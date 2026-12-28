import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { createApp } from '../../backend/src/app.js';
import { fixtureAdapter } from '../../backend/src/fixtures.js';
const { chromium } = createRequire(new URL('../../widget/package.json', import.meta.url))('playwright');
const origin = 'http://127.0.0.1:4328', directory = mkdtempSync(join(tmpdir(), 'reporter-manual-'));
const service = createApp({ directory, fixture: true, adapter: fixtureAdapter(), origin, frontendDirectory: resolve('frontend/dist'), mailer: { async send() {} } });
const server = service.app.listen(4328, '127.0.0.1');
await new Promise(r => server.once('listening', r));
const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.request.post(origin + '/api/dev/login', { data: { identityId: 'member-a' } });
  const session = await (await context.request.get(origin + '/api/session')).json();
  const headers = { Origin: origin, 'X-CSRF-Token': session.csrfToken };
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9uoAAAAASUVORK5CYII=';
  for (let i = 0; i < 1; i++) {
    const created = await context.request.post(origin + '/api/projects/project-a/reports', { headers, data: { clientReportId: 'navigation-' + i, siteId: 'site-a', capturedAt: new Date().toISOString(), description: 'Synthetic navigation report ' + i, screenshot: png, originalScreenshot: png, annotations: [], logs: [], completeness: { bytes: 0, droppedEntries: 0, shortenedValues: 0 }, environment: { pageUrl: 'http://127.0.0.1:4322/test' } } });
    assert.equal(created.status(), 201);
    const { report } = await created.json();
    const updated = await context.request.patch(origin + '/api/projects/project-a/reports/' + report.id, { headers, data: { version: 1, status: i === 27 ? 'Resolved' : i % 2 ? 'Triaged' : 'New', priority: i === 27 ? 'Low' : i % 2 ? 'Urgent' : 'High', assigneeId: i % 2 ? 'member-a' : null } });
    assert.equal(updated.status(), 200);
  }
  const page = await context.newPage(), errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(origin + '/?projectId=project-a');
  await page.locator('.report-link').click();
  await page.getByRole('button',{name:'Send update',exact:true}).click();
  const dialog=page.getByRole('dialog');
  assert.equal(await dialog.getByRole('button',{name:'Send update',exact:true}).isEnabled(),false);
  await dialog.getByRole('textbox').fill('We are investigating <b>the import</b>.');
  await dialog.getByRole('textbox').press('Escape');
  await page.getByRole('button',{name:'Send update',exact:true}).click();
  assert.match(await dialog.getByRole('textbox').innerText(),/investigating/);
  const reportId=new URL(page.url()).searchParams.get('reportId'), reportPath=origin+'/api/projects/project-a/reports/'+reportId;
  const before=(await (await context.request.get(reportPath)).json()).report;
  await context.request.patch(reportPath,{headers,data:{version:before.version,status:'In progress',priority:'High'}});
  await dialog.getByRole('button',{name:'Send update',exact:true}).click();
  await dialog.getByRole('button',{name:'Review latest status and priority',exact:true}).waitFor();
  await dialog.getByRole('button',{name:'Review latest status and priority',exact:true}).click();
  await dialog.getByText('In progress',{exact:true}).waitFor();
  await page.setViewportSize({width:390,height:844});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await dialog.getByRole('button',{name:'Send update',exact:true}).click();
  await page.getByText('Update saved. Reporter email queued.',{exact:true}).waitFor();
  const after=(await (await context.request.get(reportPath)).json()).report;
  assert.equal(after.version,before.version+1);assert.equal(after.status,'In progress');assert.equal(after.priority,'High');assert.equal(after.updates.length,2);assert.equal(after.updates[0].updateType,'submitted');
  // The editor stores Markdown, which escapes the angle brackets with backslashes; the page shows them as typed.
  assert.equal(after.updates[1].comment,'We are investigating \\<b\\>the import\\</b\\>.');
  assert.equal(await page.locator('.public-comment b').count(),0);
  await service.resumeMail();await page.getByRole('button',{name:'Refresh delivery',exact:true}).click();await page.locator('.thread article.update').last().getByText('Email sent',{exact:true}).waitFor();
  await page.reload();await page.getByText('We are investigating <b>the import</b>.').waitFor();assert.equal(await page.locator('.thread article.update').count(),2);
  assert.deepEqual(errors,[]);
  console.log('PASS: manual update, required message, Escape preservation, stale-status review, mobile layout, delivery refresh, history and unchanged report fields. Synthetic mail only.');
} finally { await browser.close();await new Promise(r=>server.close(r));service.close();if(!directory.startsWith(join(tmpdir(),'reporter-manual-')))throw Error('Unexpected directory');rmSync(directory,{recursive:true,force:true}); }
