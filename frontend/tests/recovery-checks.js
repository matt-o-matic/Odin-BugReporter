async (page) => {
  const checks = [];
  const check = (name, value) => { if (!value) throw new Error(name); checks.push(name); };
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.evaluate(async () => { await fetch('/api/dev/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ identityId: 'member-a' }) }); });
  await page.reload(); await page.getByRole('heading', { name: 'Report inbox' }).waitFor();
  await page.getByRole('searchbox', { name: 'Search', exact: true }).fill('Frontend validation 0:');
  try {
    await page.context().setOffline(true); await page.getByRole('button', { name: 'Apply filters' }).click(); await page.getByRole('alert').waitFor();
    check('read failure preserves filter input', await page.getByRole('searchbox', { name: 'Search', exact: true }).inputValue() === 'Frontend validation 0:');
  } finally { await page.context().setOffline(false); }
  await page.getByRole('button', { name: 'Retry', exact: true }).click(); await page.waitForFunction(() => document.querySelectorAll('.report-link').length === 1); check('read retry restores actual report', true);
  await page.locator('.report-link').click(); await page.getByRole('button', { name: /^Internal · / }).click(); await page.getByLabel('Add an internal comment').fill('Preserved through network failure');
  try { await page.context().setOffline(true); await page.getByRole('button', { name: 'Add comment', exact: true }).click(); await page.getByRole('alert').waitFor(); check('failed comment preserved', await page.getByLabel('Add an internal comment').innerText() === 'Preserved through network failure'); }
  finally { await page.context().setOffline(false); }
  await page.getByRole('button', { name: 'Add comment', exact: true }).click(); await page.getByText('Preserved through network failure', { exact: true }).last().waitFor(); check('comment retry succeeds', true);
  await page.getByRole('button', { name: 'Edit report' }).click(); await page.getByRole('combobox', { name: 'Status', exact: true }).selectOption('Resolved'); await page.getByRole('button', { name: 'Save changes' }).click(); await page.getByRole('button', { name: 'Edit report' }).waitFor(); check('Resolved has no deletion deadline', (await page.locator('.properties').innerText()).includes('No deletion scheduled'));
  await page.getByRole('button', { name: 'Collaborator access', exact: true }).click(); await page.getByRole('heading', { name: 'Collaborator access' }).waitFor(); await page.getByRole('button', { name: 'Email new key', exact: true }).first().click(); await page.getByRole('button', { name: 'Email key', exact: true }).click(); await page.getByText('Delivery requested. The row shows its current delivery state.').waitFor(); check('fixture mail delivery status', (await page.locator('.collaborator-row').first().innerText()).includes('sent'));
  await page.getByRole('button', { name: 'Revoke key', exact: true }).first().click(); await page.locator('dialog').getByRole('button', { name: 'Revoke key', exact: true }).click(); await page.getByText('Key revoked.', { exact: true }).waitFor(); check('revocation refreshes row', (await page.locator('.collaborator-row').first().innerText()).includes('revoked'));
  const opener = await page.context().newPage();
  await opener.goto('http://127.0.0.1:4322');
  await opener.evaluate(() => { window.addEventListener('message', event => { if (event.data?.type === 'bugreporter:authorization') window.receivedReporterMessage = { origin: event.origin, type: event.data.type, nonce: event.data.nonce, hasCode: typeof event.data.code === 'string' }; }); });
  const popupPromise = opener.waitForEvent('popup');
  await opener.evaluate(() => window.open('http://127.0.0.1:4321/connect?projectId=project-a&siteId=site-a&origin=http%3A%2F%2F127.0.0.1%3A4322&nonce=frontend-connection-check', 'frontend-connect'));
  const popup = await popupPromise; await popup.getByRole('button', { name: 'Connect website', exact: true }).click(); await popup.getByText('Access connected.', { exact: false }).waitFor();
  const received = await opener.evaluate(() => window.receivedReporterMessage);
  check('popup sends bound handoff to opener', received?.origin === 'http://127.0.0.1:4321' && received.nonce === 'frontend-connection-check' && received.hasCode);
  await popup.getByRole('button', { name: 'Close this window' }).click(); await opener.close();
  await page.getByRole('button', { name: 'Sign out' }).click(); await page.getByText('Local synthetic test identities', { exact: true }).click(); await page.getByRole('button', { name: 'outsider', exact: true }).click(); await page.getByRole('heading', { name: 'No project access' }).waitFor(); check('unassigned identity shows no report contents', await page.locator('.report-link').count() === 0);
  return { count: checks.length, checks, mail: 'Local fixture mail files only; no external transport', popup: 'Real cross-origin browser popup, fixture identity' };
}
