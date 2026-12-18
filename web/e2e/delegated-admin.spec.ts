import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import { admin, test } from './server';
import { ok, tokenLogin } from './settings-helpers';

test('delegated manager promotes a member outside their projects', async ({ page, server }) => {
  await server.createAdmin();
  const { token } = await server.post('/api/auth/password', admin);
  const password = randomUUID();
  const username = 'manager.qa';
  const manager = await server.post('/api/join', {
    name: '管理甲',
    role: 'QA',
    username,
    password,
    passwordAgain: password,
  });
  const target = await server.post('/api/join', { name: '成員乙', role: 'QA' });
  const id = target.participant.participantId;
  await ok(server, token, `/api/participants/${id}/projects`, 'PUT', { projects: ['第二專案'] });
  await ok(server, token, '/api/auth/reauth', 'POST', { password: admin.password });
  await ok(server, token, `/api/participants/${manager.participant.participantId}/workspace-role`, 'PUT', {
    role: 'admin',
  });
  const login = await server.post('/api/auth/password', { username, password });
  await tokenLogin(page, server, login.token, '/admin/accounts');
  await expect(page.locator('tr.pm-tr')).toHaveCount(3);
  await page.locator(`[data-adm-grant="${id}"]`).click();
  await page.getByTestId('confirm-ok').click();
  const field = page.locator('#device-reauth input[type=password]');
  await field.fill(password);
  await field.press('Enter');
  await expect(page.locator(`[data-adm-revoke="${id}"]`)).toBeVisible();
  await page.reload();
  await expect(page.locator('[data-adm-revoke]')).toHaveCount(3);
  const roster = await ok(server, target.token, '/api/roster');
  expect(roster.can.assignWorkspaceAdmin).toBe(true);
  expect(roster.can.manageAccounts).toBe(false);
});
