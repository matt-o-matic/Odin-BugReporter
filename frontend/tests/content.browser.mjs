import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { createApp } from '../../backend/src/app.js';
import { fixtureAdapter } from '../../backend/src/fixtures.js';
const { chromium } = createRequire(new URL('../../widget/package.json', import.meta.url))('playwright');
// AC-12: content reports in the inbox and report detail. All data is synthetic.
const origin = 'http://127.0.0.1:4350', directory = mkdtempSync(join(tmpdir(), 'reporter-content-'));
const evidence = resolve('output/playwright/content-dashboard'); mkdirSync(evidence, { recursive: true });
const adapter = fixtureAdapter();
const service = createApp({ directory, fixture: true, adapter, origin, frontendDirectory: resolve('frontend/dist'), mailer: { async send() {} },
  faultlineFetch: async () => Response.json({ ...adapter.projectReference('project-a'), reporterOrigin: origin, repositorySlug: 'acme/site' }) });
const server = service.app.listen(4350, '127.0.0.1');
await new Promise(r => server.once('listening', r));
const site = 'http://127.0.0.1:4322';
const overflow = page => page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
// Visible controls smaller than 44 CSS pixels, as in mobile.browser.mjs.
const smallTargets = page => page.evaluate(() => [...document.querySelectorAll('button, a[href], input:not([type=checkbox]):not([type=file]), select, summary, label.selection-control')].filter(element => {
  const box = element.getBoundingClientRect(), style = getComputedStyle(element);
  if (!box.width || !box.height || style.visibility === 'hidden' || element.closest('[hidden], .sr-only')) return false;
  if (element.matches('a') && style.display === 'inline' && element.closest('p, dd, li, .sub')) return false;
  return box.width < 43.5 || box.height < 43.5;
}).map(element => `${element.tagName.toLowerCase()} "${(element.getAttribute('aria-label') || element.textContent).trim().slice(0, 40)}" ${Math.round(element.getBoundingClientRect().width)}x${Math.round(element.getBoundingClientRect().height)}`));
// The selected change's overlay in image pixels, and whether the screenshot frame shows all of it.
const highlight = page => page.evaluate(() => {
  const img = document.querySelector('.content-frame img'), box = document.querySelector('.edit-highlight'), frame = document.querySelector('.content-frame');
  if (!box) return null;
  const i = img.getBoundingClientRect(), b = box.getBoundingClientRect(), f = frame.getBoundingClientRect(), scale = i.width / img.naturalWidth;
  return { x: (b.left - i.left) / scale, y: (b.top - i.top) / scale, w: b.width / scale, h: b.height / scale, inFrame: b.top >= f.top - 1 && b.bottom <= f.bottom + 1, frameInView: f.top < innerHeight && f.bottom > 0, scrollTop: frame.scrollTop };
});
// Waits until the screenshot shows the address matching the pattern and has decoded.
const imageLoaded = async (page, pattern) => {
  await page.waitForFunction(p => new RegExp(p).test(document.querySelector('.content-frame img')?.getAttribute('src') || ''), pattern.source);
  await page.locator('.content-frame img').evaluate(img => img.decode());
};
const near = (actual, expected, label) => { for (const key of ['x', 'y', 'w', 'h']) assert.ok(Math.abs(actual[key] - expected[key]) <= 3, `${label} ${key}: ${actual[key]} vs ${expected[key]}`); };
const launched = [];
try {
  const browser = await chromium.launch({ headless: true }); launched.push(browser);
  const seed = await browser.newContext();
  await seed.request.post(origin + '/api/dev/login', { data: { identityId: 'member-a' } });
  const session = await (await seed.request.get(origin + '/api/session')).json();
  const headers = { Origin: origin, 'X-CSRF-Token': session.csrfToken };
  // Page text editing is off by default; content reports need it on for their website.
  const turnedOn = await seed.request.put(origin + '/api/projects/project-a/sites/site-a/editing', { headers, data: { enabled: true } });
  assert.equal(turnedOn.status(), 200, await turnedOn.text());
  // Real PNGs drawn in the browser, with numbered boxes as the widget draws them.
  const canvasPage = await seed.newPage();
  const draw = (width, height, label, boxes = []) => canvasPage.evaluate(([width, height, label, boxes]) => {
    const canvas = Object.assign(document.createElement('canvas'), { width, height }), c = canvas.getContext('2d');
    c.fillStyle = '#ffffff'; c.fillRect(0, 0, width, height);
    c.fillStyle = '#1d2733'; c.fillRect(0, 0, width, 80);
    c.fillStyle = '#d9dfe6'; for (let y = 140; y < height - 60; y += 120) c.fillRect(80, y, width - 160, 40);
    c.fillStyle = '#202832'; c.font = '48px sans-serif'; c.fillText(label, 80, height - 20);
    for (const box of boxes) {
      c.strokeStyle = '#dd6025'; c.lineWidth = 3; c.strokeRect(box.x, box.y, box.w, box.h);
      c.fillStyle = '#dd6025'; c.fillRect(box.x, box.y, 28, 28); c.fillStyle = '#ffffff'; c.font = 'bold 20px sans-serif'; c.fillText(String(box.n), box.x + 8, box.y + 21);
    }
    return canvas.toDataURL('image/png');
  }, [width, height, label, boxes]);
  const post = async data => {
    const response = await seed.request.post(origin + '/api/projects/project-a/reports', { headers, data });
    assert.equal(response.status(), 201, await response.text());
    return (await response.json()).report.id;
  };
  const environment = path => ({ pageUrl: site + path, appVersion: 'dev-mkt-41', viewport: { width: 1280, height: 800 }, userAgent: 'Synthetic Chrome', capture: 'page', device: {} });
  const element = (selector, tag, extra = {}) => ({ selector, tag, landmark: 'main', ...extra });
  const page = (clientReportId, changeSetId, path, pageTitle, captures, edits, extra = {}) => post({ kind: 'content', clientReportId, changeSetId, siteId: 'site-a', pageTitle, environment: environment(path), captures, edits, attachments: [], ...extra });

  const box0 = { capture: 'c0', after: { x: 100, y: 200, w: 600, h: 60 }, before: { x: 100, y: 200, w: 560, h: 60 } };
  const earlier = await page('content-earlier', 'set-earlier', '/pricing', 'Pricing plans',
    [{ id: 'c0', capturedAt: '2026-10-20T10:00:00Z', after: await draw(1280, 900, 'EARLIER AFTER', [{ ...box0.after, n: 1 }]), before: await draw(1280, 900, 'EARLIER BEFORE', [{ ...box0.before, n: 1 }]) }],
    [{ id: 'x1', number: 1, target: 'text', before: 'Simple pricing', after: 'Simple pricing for every team', element: element('main h2', 'h2'), box: box0, status: 'applied' }]);
  // Pricing: two captures. Change 3 sits on the older one; change 4 is far down the newer one.
  const box3 = { capture: 'c1', after: { x: 120, y: 300, w: 610, h: 52 }, before: { x: 120, y: 300, w: 540, h: 52 } };
  const box4 = { capture: 'c2', after: { x: 100, y: 1900, w: 700, h: 60 }, before: { x: 100, y: 1900, w: 640, h: 60 } };
  const pricingCaptures = [
    { id: 'c1', capturedAt: '2026-10-25T14:02:00Z', after: await draw(1280, 1800, 'PRICING AFTER 1', [{ ...box3.after, n: 3 }]), before: await draw(1280, 1800, 'PRICING BEFORE 1', [{ ...box3.before, n: 3 }]) },
    { id: 'c2', capturedAt: '2026-10-25T14:05:00Z', after: await draw(1280, 2400, 'PRICING AFTER 2', [{ ...box4.after, n: 4 }]), before: await draw(1280, 2400, 'PRICING BEFORE 2', [{ ...box4.before, n: 4 }]) },
  ];
  const pricingEdits = [
    { id: 'e1', number: 1, target: 'title', before: 'Pricing', after: 'Plans and pricing', status: 'applied' },
    { id: 'e2', number: 2, target: 'meta-description', before: 'Simple plans.', after: 'Plans for teams of every size.', status: 'applied' },
    { id: 'e3', number: 3, target: 'text', before: 'Simple pricing for every team', after: 'Simple pricing for your whole team', status: 'applied', box: box3, supersedes: { reportId: earlier, editId: 'x1' },
      element: element('main > section:nth-of-type(2) h2', 'h2', { heading: 'Plans', source: { 'data-astro-source-file': 'src/pages/pricing.astro', 'data-astro-source-loc': '41:7' } }) },
    { id: 'e4', number: 4, target: 'text', before: 'Use <b>code</b> SAVE10 at checkout', after: 'Use <b>code</b> SAVE20 at checkout <img src=x onerror="window.injected=1">', status: 'formatting-simplified', box: box4,
      beforeHtml: 'Use &lt;b&gt;code&lt;/b&gt; <strong>SAVE10</strong> at checkout', afterHtml: 'Use &lt;b&gt;code&lt;/b&gt; <strong>SAVE20</strong> at checkout <script>window.injected=2</script>', element: element('#offer p', 'p', { heading: 'Offers' }) },
    { id: 'e5', number: 5, target: 'text', before: 'Cancel any time', after: 'Cancel any time, no questions asked', status: 'not-found', element: element('ul.terms li:nth-child(2)', 'li') },
    { id: 'e6', number: 6, target: 'text', before: 'Billing is monthly.', after: 'Billing is monthly or yearly.', status: 'applied', element: element('#faq-2 .answer p', 'p', { heading: 'How does billing work?' }) },
  ];
  const pricing = await page('content-pricing', 'set-ac12', '/pricing', 'Pricing', pricingCaptures, pricingEdits, { description: 'Please publish these before the launch on Friday.', alsoShows: [earlier] });
  const aboutBox = { capture: 'a1', after: { x: 80, y: 160, w: 500, h: 70 }, before: { x: 80, y: 160, w: 420, h: 70 } };
  const about = await page('content-about', 'set-ac12', '/about', 'About',
    [{ id: 'a1', capturedAt: '2026-10-25T14:06:00Z', after: await draw(1280, 1200, 'ABOUT AFTER', [{ ...aboutBox.after, n: 1 }]), before: await draw(1280, 1200, 'ABOUT BEFORE', [{ ...aboutBox.before, n: 1 }]) }],
    [{ id: 'b1', number: 1, target: 'text', before: 'About us', after: 'About Northline', status: 'applied', box: aboutBox, element: element('main h1', 'h1') }]);
  const contact = await page('content-contact', 'set-ac12', '/contact', 'Contact', [],
    [{ id: 'k1', number: 1, target: 'text', before: 'Email us', after: 'Email or call us', status: 'applied', element: element('main p', 'p') }]);
  const bug = await post({ clientReportId: 'content-bug', siteId: 'site-a', capturedAt: '2026-10-25T13:00:00Z', description: 'Synthetic bug: checkout button does nothing', screenshot: await draw(900, 450, 'BUG'), originalScreenshot: await draw(900, 450, 'BUG ORIGINAL'), annotations: [], logs: [], completeness: { droppedEntries: 0, shortenedValues: 0, bytes: 2 }, environment: environment('/checkout') });
  const connected = await seed.request.put(origin + '/api/projects/project-a/faultline', { headers, data: { origin: 'https://faultline.example.test', organizationId: 'org_fixture', sourceId: 'odin_fixture', token: 'a'.repeat(43) } });
  assert.equal(connected.status(), 200, await connected.text());
  await seed.close();
  const contentIds = [earlier, pricing, about, contact];

  // Desktop.
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.request.post(origin + '/api/dev/login', { data: { identityId: 'member-a' } });
  const view = await context.newPage(), errors = []; view.on('pageerror', e => errors.push(e.message));
  const rows = view.locator('.report-link'), row = id => rows.filter({ hasText: id });
  await view.goto(`${origin}/?projectId=project-a`);
  await view.waitForFunction(() => document.querySelectorAll('.report-link').length === 5);
  for (const id of contentIds) assert.equal((await row(id).locator('.badge.content').innerText()).trim(), 'Content', `badge on ${id}`);
  assert.equal(await row(bug).locator('.badge.content').count(), 0, 'no badge on the bug report');
  assert.equal((await row(pricing).locator('strong').innerText()).trim(), 'Content changes: Pricing');

  // The Kind filter, in the URL like the other filters.
  const kind = view.locator('.multi-filter').filter({ has: view.locator('.filter-label', { hasText: 'Kind' }) });
  const chooseKinds = async values => {
    await kind.locator('summary').click();
    for (const option of ['Bug', 'Content']) await kind.getByRole('checkbox', { name: option, exact: true }).setChecked(values.includes(option));
    await kind.locator('summary').press('Escape');
    await view.getByRole('button', { name: 'Apply filters' }).click();
  };
  await chooseKinds(['Content']);
  await view.waitForURL(/kind=content/);
  await view.waitForFunction(() => document.querySelectorAll('.report-link').length === 4);
  for (const id of contentIds) assert.equal(await row(id).count(), 1, `content filter lists ${id}`);
  assert.equal(await view.locator('.report-link .badge.content').count(), 4, 'every listed report is content');
  await view.reload();
  await view.waitForFunction(() => document.querySelectorAll('.report-link').length === 4);
  assert.equal(await kind.locator('summary').getAttribute('aria-label'), 'Kind: 1 selected');
  await view.screenshot({ path: join(evidence, 'desktop-inbox-content-filter.png'), fullPage: true });
  await chooseKinds(['Bug']);
  await view.waitForURL(/kind=bug/);
  await view.waitForFunction(() => document.querySelectorAll('.report-link').length === 1);
  assert.equal(await row(bug).count(), 1);
  await chooseKinds(['Bug', 'Content']);
  await view.waitForFunction(() => document.querySelectorAll('.report-link').length === 5);

  // Content report detail.
  const open = async (id, query = '') => { await view.goto(`${origin}/?projectId=project-a&reportId=${id}${query}`); await view.getByRole('heading', { name: 'Report details' }).waitFor(); };
  await open(pricing);
  assert.equal((await view.locator('h1.description').innerText()).trim(), 'Content changes: Pricing');
  await view.waitForFunction(() => document.title === 'Content changes: Pricing · Bug Reporter');
  assert.equal(await view.locator('.evidence > .row .badge.content').count(), 1, 'badge in the detail header');
  const tabs = view.getByRole('group', { name: 'Report evidence' });
  assert.deepEqual((await tabs.getByRole('button').allInnerTexts()).map(text => text.trim()), ['Changes · 6']);
  assert.equal((await view.getByRole('region', { name: 'Note from the reporter' }).innerText()).includes('Please publish these before the launch on Friday.'), true);
  assert.equal(await view.getByRole('heading', { name: 'Description', exact: true }).count(), 0, 'the generated description is not repeated');
  const facts = await view.locator('aside.properties dl').last().locator('dt').allInnerTexts();
  assert.deepEqual(facts, ['Page', 'Page title', 'Captured', 'Application version', 'Browser', 'Retention']);
  assert.equal((await view.locator('aside.properties dl').last().locator('dd').nth(1).innerText()).trim(), 'Pricing');

  const picker = view.getByRole('group', { name: 'Screenshot', exact: true }), sides = view.getByRole('group', { name: 'Before or after the changes' });
  const image = view.locator('.content-frame img');
  const loaded = (pattern, page = view) => imageLoaded(page, pattern);
  assert.deepEqual((await picker.getByRole('button').allInnerTexts()).map(text => text.trim()), ['Screenshot 1', 'Screenshot 2']);
  assert.equal(await picker.getByRole('button', { name: 'Screenshot 1' }).getAttribute('aria-pressed'), 'true', 'the newest capture shows first');
  await loaded(/\/content-images\/c2\/after/);
  assert.match(await view.locator('.content-screenshots').innerText(), /Boxes for changes 4/);
  await sides.getByRole('button', { name: 'Before' }).click();
  await view.waitForURL(/original=1/);
  await loaded(/\/content-images\/c2\/before/);
  assert.equal(await sides.getByRole('button', { name: 'Before' }).getAttribute('aria-pressed'), 'true');
  await sides.getByRole('button', { name: 'After' }).click();
  await loaded(/\/content-images\/c2\/after/);
  await picker.getByRole('button', { name: 'Screenshot 2' }).click();
  await loaded(/\/content-images\/c1\/after/);
  assert.match(await view.locator('.content-screenshots').innerText(), /Boxes for changes 3/);
  await picker.getByRole('button', { name: 'Screenshot 1' }).click();
  await loaded(/\/content-images\/c2\/after/);

  // Word diffs, statuses, page details, and source hints.
  const change = number => view.locator('.content-edits > li').filter({ has: view.locator('.edit-number', { hasText: new RegExp(`^${number}$`) }) });
  const words = async (number, tag) => (await change(number).locator(`.content-diff ${tag}`).allInnerTexts()).map(text => text.trim());
  assert.deepEqual(await words(3, 'del'), ['every']);
  assert.deepEqual(await words(3, 'ins'), ['your whole']);
  assert.match(await change(3).locator('.content-diff').innerText(), /^Simple pricing for every\s*your whole team$/);
  assert.deepEqual(await words(4, 'del'), ['SAVE10']);
  assert.deepEqual(await words(1, 'ins'), ['Plans and pricing']);
  const pageDetails = view.getByRole('region', { name: 'Page details' });
  assert.deepEqual((await pageDetails.locator('.edit-place strong').allInnerTexts()).map(text => text.trim()), ['Page title', 'Meta description']);
  assert.equal(await pageDetails.getByText('Not visible in the screenshots').count(), 0);
  assert.equal(await pageDetails.getByRole('button').count(), 0, 'page details have no box to show');
  const pageText = view.getByRole('region', { name: 'Page text' });
  assert.deepEqual((await pageText.locator('.edit-number').allInnerTexts()).map(text => text.trim()), ['3', '4', '5', '6']);
  assert.equal((await change(3).locator('.edit-place').innerText()).replace(/\s+/g, ' ').trim(), 'h2 in main Under “Plans”');
  assert.equal(await change(3).locator('.badge.caution').count(), 0, 'applied changes have no label');
  assert.equal((await change(4).locator('.badge.caution').innerText()).trim(), 'Formatting simplified');
  assert.equal((await change(5).locator('.badge.caution').innerText()).trim(), 'Not found on the page when sent');
  assert.equal(await change(5).getByText('Not visible in the screenshots').count(), 1);
  assert.equal(await change(5).getByRole('button').count(), 0, 'a change without a box cannot be shown');
  assert.equal(await change(6).locator('.badge.caution').count(), 0);
  assert.equal(await change(6).getByText('Not visible in the screenshots').count(), 1);
  const hints = change(3).locator('.edit-hints');
  assert.match(await hints.innerText(), /main > section:nth-of-type\(2\) h2/);
  assert.match(await hints.innerText(), /data-astro-source-file="src\/pages\/pricing\.astro"/);
  assert.match(await hints.innerText(), /data-astro-source-loc="41:7"/);
  assert.match(await hints.locator('dd').last().evaluate(e => getComputedStyle(e).fontFamily), /monospace/i);

  // HTML in edit text and markup stays text.
  assert.match(await change(4).locator('.content-diff').innerText(), /Use <b>code<\/b> SAVE10\s*SAVE20 at checkout <img src=x onerror="window.injected=1">/);
  await change(4).getByText('Original and new markup').click();
  const markup = await change(4).locator('details pre').allInnerTexts();
  assert.equal(markup[0], 'Use &lt;b&gt;code&lt;/b&gt; <strong>SAVE10</strong> at checkout');
  assert.equal(markup[1], 'Use &lt;b&gt;code&lt;/b&gt; <strong>SAVE20</strong> at checkout <script>window.injected=2</script>');
  assert.equal(await view.locator('.content-diff, .edit-hints, .content-edits details').locator('b, strong, img, script').count(), 0, 'no recorded markup became elements');
  assert.equal(await view.evaluate(() => window.injected), undefined);

  // Selecting a change opens its capture and highlights its box on the side shown.
  await change(3).getByRole('button').click();
  await loaded(/\/content-images\/c1\/after/);
  assert.equal(await picker.getByRole('button', { name: 'Screenshot 2' }).getAttribute('aria-pressed'), 'true');
  assert.equal(await change(3).getByRole('button').getAttribute('aria-pressed'), 'true');
  let shown = await highlight(view);
  near(shown, box3.after, 'change 3 after');
  assert.ok(shown.inFrame && shown.frameInView, 'change 3 box in view: ' + JSON.stringify(shown));
  await view.screenshot({ path: join(evidence, 'desktop-highlight-after.png') });
  await sides.getByRole('button', { name: 'Before' }).click();
  await loaded(/\/content-images\/c1\/before/);
  near(await highlight(view), box3.before, 'change 3 before');
  await view.screenshot({ path: join(evidence, 'desktop-highlight-before.png') });
  await change(4).getByRole('button').click();
  await loaded(/\/content-images\/c2\/before/);
  shown = await highlight(view);
  near(shown, box4.before, 'change 4 before');
  assert.ok(shown.inFrame && shown.frameInView && shown.scrollTop > 0, 'the screenshot scrolls to change 4: ' + JSON.stringify(shown));
  await view.screenshot({ path: join(evidence, 'desktop-highlight-scrolled.png') });
  await view.getByRole('button', { name: 'Zoom screenshot' }).click();
  const zoom = view.getByRole('dialog', { name: 'Before screenshot' });
  await zoom.waitFor();
  assert.match(await zoom.locator('img').getAttribute('src'), /\/content-images\/c2\/before/);
  await view.screenshot({ path: join(evidence, 'desktop-zoom-before.png') });
  await view.keyboard.press('Escape');
  await zoom.waitFor({ state: 'hidden' });
  await sides.getByRole('button', { name: 'After' }).click();
  await loaded(/\/content-images\/c2\/after/);
  near(await highlight(view), box4.after, 'change 4 after');
  await picker.getByRole('button', { name: 'Screenshot 2' }).click();
  await view.waitForFunction(() => !document.querySelector('.edit-highlight'));
  assert.equal(await change(4).getByRole('button').getAttribute('aria-pressed'), 'false', 'choosing another screenshot clears the selection');
  await view.screenshot({ path: join(evidence, 'desktop-detail-pricing.png'), fullPage: true });

  // Links to earlier reports.
  const replaces = change(3).getByText('Replaces wording sent in');
  assert.equal((await replaces.getByRole('link').innerText()).trim(), earlier);
  const also = view.getByText('The after screenshots also show changes from');
  assert.equal((await also.getByRole('link').innerText()).trim(), earlier);
  await replaces.getByRole('link').click();
  await view.waitForURL(new RegExp(`reportId=${earlier}`));
  await view.getByRole('heading', { name: 'Content changes: Pricing plans' }).waitFor();
  assert.equal(await view.getByRole('heading', { name: /^Sent with/ }).count(), 0, 'a report sent alone lists no other pages');
  await view.goBack();
  await view.getByRole('heading', { name: 'Content changes: Pricing', exact: true }).waitFor();
  await view.getByText('The after screenshots also show changes from').getByRole('link').click();
  await view.waitForURL(new RegExp(`reportId=${earlier}`));
  await view.goBack();

  // The change set links each page to the other two.
  const others = view.getByRole('region', { name: 'Sent with 2 other pages' });
  await others.waitFor();
  assert.deepEqual((await others.getByRole('link').allInnerTexts()).map(text => text.trim()), ['Content changes: About', 'Content changes: Contact']);
  assert.match(await others.innerText(), /127\.0\.0\.1:4322\/about · New/);
  await others.getByRole('link', { name: 'Content changes: About' }).click();
  await view.waitForURL(new RegExp(`reportId=${about}`));
  await view.getByRole('heading', { name: 'Content changes: About', exact: true }).waitFor();
  assert.deepEqual((await view.getByRole('region', { name: 'Sent with 2 other pages' }).getByRole('link').allInnerTexts()).map(text => text.trim()), ['Content changes: Pricing', 'Content changes: Contact']);
  assert.equal(await view.getByRole('group', { name: 'Screenshot', exact: true }).count(), 0, 'one capture needs no picker');
  await view.screenshot({ path: join(evidence, 'desktop-detail-about.png'), fullPage: true });
  await view.getByRole('region', { name: 'Sent with 2 other pages' }).getByRole('link', { name: 'Content changes: Contact' }).click();
  await view.waitForURL(new RegExp(`reportId=${contact}`));
  await view.getByText('No screenshots were sent with these changes.').waitFor();
  assert.equal(await view.getByText('Not visible in the screenshots').count(), 1);

  // A failing image route shows the existing retry message.
  await view.route('**/content-images/**', route => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":{"message":"Synthetic failure"}}' }));
  await open(pricing);
  await view.getByText('The screenshot could not be loaded.').scrollIntoViewIfNeeded();
  await view.screenshot({ path: join(evidence, 'desktop-image-failure.png') });
  await view.unroute('**/content-images/**');
  await view.getByRole('button', { name: 'Retry image' }).click();
  await loaded(/\/content-images\/c2\/after\?retry=1/);
  assert.equal(await image.evaluate(img => img.naturalWidth), 1280);

  // FaultLine lists what a content report sends; a bug report is unchanged.
  const included = async () => {
    await view.getByRole('button', { name: 'Send to FaultLine', exact: true }).click();
    const dialog = view.getByRole('dialog', { name: 'Send to FaultLine' });
    await dialog.getByText('Included in the incident').waitFor();
    const items = (await dialog.locator('.transfer-list li').allInnerTexts()).map(text => text.trim());
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    return items;
  };
  assert.deepEqual(await included(), ['Description and report details', 'Before and after screenshots and the requested changes']);
  await open(contact);
  assert.deepEqual(await included(), ['Description and report details', 'The requested changes']);
  await open(bug);
  assert.deepEqual(await included(), ['Description and report details', 'Screenshots and annotations', 'Console logs and page information']);
  assert.deepEqual((await view.getByRole('group', { name: 'Report evidence' }).getByRole('button').allInnerTexts()).map(text => text.trim()), ['Screenshot', 'Console · 0']);
  assert.equal(await view.getByRole('button', { name: 'Annotated' }).count(), 1);
  assert.equal(await view.locator('.badge.content').count(), 0);
  assert.equal((await view.locator('h1.description').innerText()).trim(), 'Synthetic bug: checkout button does nothing');

  // Project settings show each website's page text editing setting, which turns off and on directly.
  const editingStatus = async () => (await (await context.request.get(origin + '/api/widget/status?projectId=project-a&siteId=site-a', { headers: { Origin: 'http://127.0.0.1:4322' } })).json()).contentEditing;
  await view.goto(origin + '/?projectId=project-a&view=settings');
  const turnOff = view.getByRole('button', { name: 'Turn off page text editing for http://127.0.0.1:4322' });
  await turnOff.waitFor();
  assert.equal(await turnOff.innerText(), 'Turn off editing');
  await view.locator('.site-editing').first().scrollIntoViewIfNeeded();
  await view.screenshot({ path: join(evidence, 'desktop-settings-editing-on.png') });
  await turnOff.click();
  await view.getByText('Page text editing is off for http://127.0.0.1:4322.', { exact: false }).waitFor();
  const turnOn = view.getByRole('button', { name: 'Turn on page text editing for http://127.0.0.1:4322' });
  assert.equal(await turnOn.innerText(), 'Turn on editing');
  assert.equal(await editingStatus(), false);
  assert.equal(await view.getByRole('button', { name: 'Turn on page text editing for http://localhost:4323' }).count(), 1, 'other websites stay off');
  await turnOn.click();
  await turnOff.waitFor();
  assert.equal(await editingStatus(), true);
  assert.deepEqual(errors, []);
  await context.close();

  // Phone width.
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
  await phone.request.post(origin + '/api/dev/login', { data: { identityId: 'member-a' } });
  const mobile = await phone.newPage(), mobileErrors = []; mobile.on('pageerror', e => mobileErrors.push(e.message));
  await mobile.goto(`${origin}/?projectId=project-a&kind=content`);
  await mobile.waitForFunction(() => document.querySelectorAll('.report-link').length === 4);
  assert.equal(await overflow(mobile), false, 'phone inbox overflows');
  assert.deepEqual(await smallTargets(mobile), [], 'phone inbox controls under 44px');
  await mobile.screenshot({ path: join(evidence, 'phone-390x844-inbox.png'), fullPage: true });
  await mobile.goto(`${origin}/?projectId=project-a&reportId=${pricing}`);
  await mobile.getByRole('heading', { name: 'Report details' }).waitFor();
  await mobile.locator('.content-frame img').evaluate(img => img.decode());
  assert.equal(await overflow(mobile), false, 'phone detail overflows');
  assert.deepEqual(await smallTargets(mobile), [], 'phone detail controls under 44px');
  await mobile.screenshot({ path: join(evidence, 'phone-390x844-detail.png'), fullPage: true });
  await mobile.getByRole('region', { name: 'Page text' }).screenshot({ path: join(evidence, 'phone-390x844-page-text.png') });
  await mobile.locator('.content-edits > li').filter({ has: mobile.locator('.edit-number', { hasText: /^4$/ }) }).getByRole('button').tap();
  await mobile.locator('.edit-highlight').waitFor();
  shown = await highlight(mobile);
  near(shown, box4.after, 'phone change 4 after');
  assert.ok(shown.inFrame && shown.frameInView, 'phone change 4 in view: ' + JSON.stringify(shown));
  await mobile.screenshot({ path: join(evidence, 'phone-390x844-highlight.png') });
  await mobile.getByRole('group', { name: 'Before or after the changes' }).getByRole('button', { name: 'Before' }).tap();
  await mobile.waitForURL(/original=1/);
  await loaded(/\/content-images\/c2\/before/, mobile);
  shown = await highlight(mobile);
  near(shown, box4.before, 'phone change 4 before');
  assert.ok(shown.inFrame && shown.frameInView, 'phone change 4 before in view: ' + JSON.stringify(shown));
  await mobile.screenshot({ path: join(evidence, 'phone-390x844-highlight-before.png') });
  assert.equal(await overflow(mobile), false, 'phone highlight overflows');
  assert.deepEqual(mobileErrors, []);
  await phone.close();
  console.log(JSON.stringify({ result: 'passed', reports: { earlier, pricing, about, contact, bug }, runs: ['chromium-1440x900', 'chromium-390x844'], evidence }));
} finally { for (const browser of launched) await browser.close(); service.stopFaultline(); server.close(); service.close(); rmSync(directory, { recursive: true, force: true }); }
