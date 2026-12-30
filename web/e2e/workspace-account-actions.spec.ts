import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import { admin, test } from './server';
import { ok, tokenLogin, request } from './settings-helpers';

test('secondary workspace accounts save cross-project changes and recover shared sign-in', async ({
  page,
  browser,
  server,
}) => {
  await server.createAdmin();
  const { token } = await server.post('/api/auth/password', admin);
  await ok(server, token, '/api/auth/reauth', 'POST', { password: admin.password });
  const target = await server.post('/api/join', { name: '共享成員', role: 'QA' });
  const id = target.participant.participantId;
  const { id: workspace } = await ok(server, token, '/api/workspaces', 'POST', { name: 'BetaQA' });
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'X-Aigile-Workspace': workspace,
  };
  const res = await fetch(`${server.url}/api/workspaces/${workspace}/members`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ participantId: id }),
  });
  expect(res.ok).toBe(true);
  await page.addInitScript(ws => {
    sessionStorage.setItem('aigile-workspace', ws);
    localStorage.setItem('aigile-lang', 'zh');
  }, workspace);
  await tokenLogin(page, server, token, '/admin/accounts');
  const cross = page.locator(`[data-pm-cross="${id}"]`);
  await cross.click();
  const save = page.getByRole('button', { name: '儲存', exact: true });
  await page.route(
    '**/api/members/matrix',
    route => route.fulfill({ status: 409, json: { error: { code: 'CONFLICT', message: '請重試' } } }),
    { times: 1 },
  );
  await save.click();
  await expect(page.getByText('請重試', { exact: true })).toBeVisible();
  await expect(cross).toHaveAttribute('aria-checked', 'true');
  await save.click();
  await expect(page.getByText('已儲存', { exact: true })).toBeVisible(); // 伺服器回應了才重新整理
  await page.reload();
  await expect(cross).toHaveAttribute('aria-checked', 'true');
  await cross.click();
  await save.click();
  await expect(page.getByText('已儲存', { exact: true })).toBeVisible(); // 伺服器回應了才重新整理
  await page.reload();
  await expect(cross).toHaveAttribute('aria-checked', 'false');
  const reset = page
    .getByRole('row')
    .filter({ hasText: '共享成員' })
    .getByRole('button', { name: '重設登入…' });
  await reset.click();
  await expect(page.locator('.confirm-root')).toContainText('所有工作區');
  await expect(page.locator('.confirm-root')).toContainText('所有裝置');
  await page.getByTestId('confirm-cancel').click();
  expect((await request(server, target.token, '/api/me')).status).toBe(200);
  await reset.click();
  await page.getByTestId('confirm-ok').click();
  await expect(page.locator('#inv-url')).toBeVisible();
  expect((await request(server, target.token, '/api/me')).status).toBe(401);
  const guest = await browser.newPage();
  try {
    await guest.goto((await page.locator('#inv-url').innerText()).trim());
    const password = randomUUID();
    await guest.locator('.inv-pwd [name=username]').fill('recovered.user');
    await guest.locator('.inv-pwd [name=password]').fill(password);
    await guest.locator('.inv-pwd [name=passwordAgain]').fill(password);
    await guest.getByTestId('invite-submit').click();
    await guest.waitForURL('**/hub', { waitUntil: 'domcontentloaded' });
    expect(await guest.evaluate(() => sessionStorage.getItem('aigile-workspace'))).toBe(workspace);
    const login = await server.post('/api/auth/password', { username: 'recovered.user', password });
    expect(login.participant.participantId).toBe(id);
  } finally {
    await guest.close();
  }
});
