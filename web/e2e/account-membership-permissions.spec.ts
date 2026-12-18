import path from 'node:path';
import { expect, type Page } from '@playwright/test';
import { noHScroll, ok, request, tokenLogin } from './settings-helpers';
import { admin, test } from './server';

const main = '預設專案';
const hidden = '第二專案';
const matrix = '/api/members/matrix';

test.use({ viewport: { width: 1280, height: 900 } });
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('aigile-lang', 'zh'));
});

async function screenshot(page: Page, name: string) {
  expect(await noHScroll(page)).toBe(true);
  if (process.env.PLAT816_SHOTS) {
    await page.screenshot({ path: path.join(process.env.PLAT816_SHOTS, name), animations: 'disabled' });
  }
}

test('only platform admins see and can use account disable and restore', async ({ page, server }) => {
  await server.createAdmin();
  const { token: owner } = await server.post('/api/auth/password', admin);
  const manager = await server.post('/api/join', { name: '工作區管理測試', role: 'QA' });
  const target = await server.post('/api/join', { name: '一般帳號測試', role: 'QA' });
  const managerId = manager.participant.participantId;
  const targetId = target.participant.participantId;
  const disable = `/api/participants/${targetId}/disable`;
  const enable = `/api/participants/${targetId}/enable`;
  // 新管理員尚未加入任何專案，仍應看見其他管理員與一般成員。
  await ok(server, owner, '/api/auth/reauth', 'POST', { password: admin.password });
  await ok(server, owner, `/api/participants/${managerId}/workspace-role`, 'PUT', { role: 'admin' });
  expect((await request(server, manager.token, disable, 'POST', {})).status).toBe(403);
  expect((await request(server, manager.token, enable, 'POST', {})).status).toBe(403);

  await tokenLogin(page, server, manager.token, '/admin/accounts');
  await expect(page.getByRole('row').filter({ hasText: admin.name })).toBeVisible();
  const row = page.getByRole('row').filter({ hasText: '一般帳號測試' });
  await expect(row.getByRole('button', { name: '重設登入…' })).toBeVisible();
  await screenshot(page, 'accounts-workspace-admin.png');
  await expect(row.getByRole('button', { name: '停用…' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '恢復', exact: true })).toHaveCount(0);

  await tokenLogin(page, server, owner, '/admin/accounts');
  await row.getByRole('button', { name: '停用…' }).click();
  const disabled = page.waitForResponse(r => r.url().endsWith(disable) && r.ok());
  await page.getByTestId('confirm-ok').click();
  await disabled;
  const restore = page.getByRole('button', { name: '恢復', exact: true });
  await expect(restore).toBeVisible();
  await screenshot(page, 'accounts-platform-admin.png');
  const enabled = page.waitForResponse(r => r.url().endsWith(enable) && r.ok());
  await restore.click();
  await enabled;
  await expect(row).toBeVisible();
});

test('a project lead saves membership and view-only changes without touching a hidden project', async ({
  page,
  server,
}) => {
  const owner = await server.createAdmin();
  const leader = await server.post('/api/join', { name: '負責人測試', role: 'QA' });
  const target = await server.post('/api/join', { name: '跨兩專案測試', role: 'QA' });
  const id = target.participant.participantId;
  await ok(server, owner, matrix, 'PUT', {
    changes: [
      { id: leader.participant.participantId, projects: [main], leaderOf: [main] },
      { id, projects: [main, hidden], readOnlyIn: [hidden] },
    ],
  });
  const membership = async () => {
    const [people, projects] = await Promise.all([
      ok(server, owner, '/api/participants'),
      ok(server, owner, '/api/projects'),
    ]);
    return {
      projects: people.items.find((p: { participantId: string }) => p.participantId === id).projects,
      readOnlyIn: [main, hidden].filter(project => projects.readOnly[project]?.includes(id)),
    };
  };
  expect((await ok(server, leader.token, '/api/projects')).items.map((p: { id: string }) => p.id)).toEqual([
    main,
  ]);
  await tokenLogin(page, server, leader.token, '/p/main/settings/membership');
  await page.locator(`[data-membership-ro="${id}"]`).click();
  const save = page.locator('[data-settings-save]');
  const dryRun = page.waitForResponse(
    r => r.url().endsWith(matrix) && r.request().method() === 'PUT' && r.request().postDataJSON().dryRun,
  );
  await save.click();
  const preview = await dryRun;
  if (!preview.ok()) {
    await expect(page.getByText(/不能改那個專案的權限/)).toBeVisible();
    await screenshot(page, 'membership-save.png');
  }
  expect(preview.status()).toBe(200);
  expect(preview.request().postDataJSON()).toEqual({
    project: main,
    changes: [{ id, readOnly: true }],
    dryRun: true,
  });
  await expect(save).toHaveCount(0);
  await expect(page.locator(`[data-membership-ro="${id}"]`)).toHaveAttribute('aria-pressed', 'true');
  await screenshot(page, 'membership-save.png');
  expect(await membership()).toMatchObject({
    projects: expect.arrayContaining([main, hidden]),
    readOnlyIn: expect.arrayContaining([main, hidden]),
  });

  await page.locator(`[data-member-row="${id}"]`).getByRole('button', { name: '移除' }).click();
  await save.click();
  await expect(save).toHaveCount(0);
  expect(await membership()).toMatchObject({ projects: [hidden], readOnlyIn: [hidden] });
});
