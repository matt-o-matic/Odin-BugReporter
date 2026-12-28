async (page) => {
  await page.getByRole('button', { name: 'Collaborator access', exact: true }).click();
  await page.getByRole('heading', { name: 'Collaborator access', exact: true }).waitFor();
  const row = page.locator('.collaborator-row').filter({ hasText: 'redeemed' }).first();
  await row.getByRole('button', { name: 'Revoke access', exact: true }).click();
  const dialog = page.locator('dialog');
  if (!(await dialog.getByRole('heading', { name: 'Revoke reporting access', exact: true }).isVisible())) throw new Error('Access-specific heading missing');
  if (!(await dialog.innerText()).includes('ends all reporting logins for this collaborator in this project')) throw new Error('Remembered access consequence missing');
  if (!(await dialog.getByRole('button', { name: 'Revoke access', exact: true }).isVisible())) throw new Error('Access-specific action missing');
  await page.screenshot({ path: 'frontend/revoke-access-desktop.png', fullPage: true });
  await page.keyboard.press('Escape');
  if (await dialog.evaluate(el => el.open)) throw new Error('Escape did not cancel');
  if (!(await row.innerText()).includes('redeemed')) throw new Error('Cancel changed key status');
  return { passed: 5, checks: ['Redeemed row exposes Revoke access', 'Access-specific heading and action', 'Project-wide reporting login consequence explained', 'Escape cancels dialog', 'Cancellation preserves redeemed status'], mutation: 'None; root owns actual revocation after capture validation' };
}
