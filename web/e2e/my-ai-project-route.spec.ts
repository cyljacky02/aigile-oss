import { expect } from '@playwright/test';
import { admin, passwordLogin, test } from './server';

test('專案的我的 AI 保持專案範圍，重新整理後仍可看全部', async ({ page, server }) => {
  const token = await server.createAdmin();
  const base = {
    roleKey: 'PG',
    role: '程式開發',
    duties: 'test',
    style: 'test',
    autonomy: 'test',
    mustConfirm: 'test',
    handoff: 'test',
  };
  await server.post('/api/my-ais', { ...base, name: '平台助手', projects: ['預設專案'] }, token);
  await server.post('/api/my-ais', { ...base, name: '第二助手', projects: ['第二專案'] }, token);
  await page.goto(server.url);
  await passwordLogin(page, admin.username, admin.password);
  await expect(page.getByTestId('app')).toBeVisible();
  await page.goto(server.url + '/p/second/messages');
  await page.locator('[data-testid="avatar-button"]:visible').click();
  await page.getByTestId('menu-myai').click();
  await expect(page).toHaveURL(/\/p\/second\/my-ai$/);
  await expect(page.getByTestId('ai-row')).toHaveCount(1);
  await expect(page.getByTestId('ai-row')).toContainText('第二助手');
  await page.reload();
  await expect(page.getByTestId('ai-row')).toContainText('第二助手');
  await page.locator('[data-testid="avatar-button"]:visible').click();
  await page.getByRole('menuitem', { name: /管理員設定/ }).click();
  await expect(page).toHaveURL(/\/admin/);
  await page.goto(server.url + '/p/second/my-ai');
  await expect(page.getByTestId('ai-row')).toContainText('第二助手');
  await page.getByRole('button', { name: /看全部 AI/ }).click();
  await expect(page).toHaveURL(/\/my-ai$/);
  await expect(page.getByTestId('ai-row')).toHaveCount(2);
});

test('專案清單還沒載入就點「我的 AI」，也留在那個專案', async ({ page, server }) => {
  await server.createAdmin();
  await page.goto(server.url);
  await passwordLogin(page, admin.username, admin.password);
  await expect(page.getByTestId('app')).toBeVisible();
  let release = () => {};
  const held = new Promise<void>(resolve => (release = resolve));
  await page.route(/\/api\/projects(\?|$)/, async route => {
    await held;
    await route.continue();
  });
  await page.goto(server.url + '/p/second/messages');
  await page.locator('[data-testid="avatar-button"]:visible').click();
  await page.getByTestId('menu-myai').click();
  release();
  await expect(page).toHaveURL(/\/p\/second\/my-ai$/);
});

test('跨專案不套用看不到的已記住篩選', async ({ page, server }) => {
  const token = await server.createAdmin();
  const base = {
    roleKey: 'PG',
    duties: 'test',
    style: 'test',
    autonomy: 'test',
    mustConfirm: 'test',
    handoff: 'test',
  };
  for (let i = 0; i < 2; i++)
    await server.post(
      '/api/my-ais',
      { ...base, name: `甲助手${i}`, role: '品質', projects: ['預設專案'] },
      token,
    );
  for (let i = 0; i < 7; i++)
    await server.post(
      '/api/my-ais',
      { ...base, name: `乙助手${i}`, role: '程式開發', projects: ['第二專案'] },
      token,
    );
  await server.post(
    '/api/my-ais',
    { ...base, name: '共同助手', role: '程式開發', projects: ['預設專案', '第二專案'] },
    token,
  );
  await page.goto(server.url);
  await passwordLogin(page, admin.username, admin.password);
  await expect(page.getByTestId('app')).toBeVisible();
  await page.evaluate(() =>
    localStorage.setItem('aigile-find:myai', JSON.stringify({ role: '品質', proj: '預設專案' })),
  );
  await page.goto(server.url + '/p/second/my-ai');
  await expect(page.getByTestId('ai-row')).toHaveCount(8);
  await expect(page.locator('#ma-find').getByLabel('專案', { exact: true })).toHaveCount(0);
  await page.goto(server.url + '/my-ai');
  await expect(page.getByTestId('ai-row')).toHaveCount(2);
  await page.getByRole('button', { name: '清除篩選' }).first().click();
  await expect(page.getByTestId('ai-row')).toHaveCount(10);
});
