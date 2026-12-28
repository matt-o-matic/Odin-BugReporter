async (page) => {
  const checks = [];
  const check = (name, value) => { if (!value) throw new Error(name); checks.push(name); };
  await page.goto('http://127.0.0.1:4321');
  await page.evaluate(async () => { const r = await fetch('/api/dev/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ identityId: 'member-a' }) }); if (!r.ok) throw new Error('Local fixture login required'); });
  const people = [
    { id: 'ui-pending', name: 'Pending key, older active login', email: 'pending@example.test', hasActiveAccess: true, key: { id: 'mock-pending', status: 'queued', expiresAt: '2026-09-25T00:00:00Z' } },
    { id: 'ui-revoked', name: 'Revoked key, older active login', email: 'revoked@example.test', hasActiveAccess: true, key: { id: 'mock-revoked', status: 'revoked', expiresAt: '2026-09-25T00:00:00Z' } },
    { id: 'ui-expired', name: 'Expired key, no active login', email: 'expired@example.test', hasActiveAccess: false, key: { id: 'mock-expired', status: 'expired', expiresAt: '2026-09-01T00:00:00Z' } },
  ];
  const mutations = [];
  const handle = async route => {
    const req = route.request();
    if (req.method() === 'GET') return route.fulfill({ json: { collaborators: people } });
    const path = req.url().replace(/^https?:\/\/[^/]+/, '').split('?')[0];
    mutations.push({ path, csrfPresent: !!req.headers()['x-csrf-token'] });
    const person = people.find(item => path.endsWith('/collaborators/' + item.id + '/revoke-access'));
    if (!person) return route.fulfill({ status: 400, json: { error: { message: 'Unexpected mutation in UI fixture' } } });
    person.hasActiveAccess = false; person.key.status = 'revoked';
    return route.fulfill({ json: { ok: true } });
  };
  await page.route('**/api/projects/project-a/collaborators**', handle);
  try {
    await page.reload(); await page.getByRole('button', { name: 'Collaborator access', exact: true }).click();
    const pending = page.locator('.collaborator-row').filter({ hasText: 'Pending key, older active login' });
    const revoked = page.locator('.collaborator-row').filter({ hasText: 'Revoked key, older active login' });
    const expired = page.locator('.collaborator-row').filter({ hasText: 'Expired key, no active login' });
    await pending.waitFor();
    check('pending latest key keeps Revoke key', await pending.getByRole('button', { name: 'Revoke key', exact: true }).isVisible());
    check('pending latest key does not hide older active access', await pending.getByRole('button', { name: 'Revoke access', exact: true }).isVisible());
    check('revoked latest key does not hide older active access', await revoked.getByRole('button', { name: 'Revoke access', exact: true }).isVisible());
    check('revoked latest key has no unused-key revoke', await revoked.getByRole('button', { name: 'Revoke key', exact: true }).count() === 0);
    check('no active login has no access-revoke action', await expired.getByRole('button', { name: 'Revoke access', exact: true }).count() === 0);
    await pending.getByRole('button', { name: 'Revoke key', exact: true }).click();
    check('unused key confirmation stays limited', (await page.locator('dialog').innerText()).includes('This unused key will no longer grant access.'));
    await page.keyboard.press('Escape');
    await pending.getByRole('button', { name: 'Revoke access', exact: true }).click();
    check('access dialog explains all project logins and keys', (await page.locator('dialog').innerText()).includes('all reporting logins for this collaborator in this project and revokes all unused keys'));
    await page.locator('dialog').getByRole('button', { name: 'Revoke access', exact: true }).click();
    await page.getByText('Reporting access and keys revoked for this project.', { exact: true }).waitFor();
    check('dedicated CSRF mutation is called', mutations.length === 1 && mutations[0].path === '/api/projects/project-a/collaborators/ui-pending/revoke-access' && mutations[0].csrfPresent);
    check('row refresh removes revoked access action', await pending.getByRole('button', { name: 'Revoke access', exact: true }).count() === 0);
    check('other collaborator access action remains', await revoked.getByRole('button', { name: 'Revoke access', exact: true }).isVisible());
    return { checks, passed: checks.length, evidence: 'Isolated UI response fixtures only; no actual revocation or email. Backend tests establish lifecycle semantics.' };
  } finally { await page.unroute('**/api/projects/project-a/collaborators**', handle); }
}
