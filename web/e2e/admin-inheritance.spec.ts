// 工作區管理員能打開並管理沒加入的私人專案，但它不算「我的專案」；一般成員看不到
import { expect } from '@playwright/test';
import { test } from './server';
import { ok, tokenLogin } from './settings-helpers';

test('管理員從側欄打開沒加入的私人專案，一般成員看不到', async ({ page, server }) => {
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  const boss = (await ok(server, null, '/api/join', 'POST', { name: '平台管理員' })).token;
  const lead = await ok(server, null, '/api/join', 'POST', { name: '專案負責人' });
  const other = (await ok(server, null, '/api/join', 'POST', { name: '一般成員' })).token;
  await ok(server, boss, '/api/workspace/settings', 'PUT', { createProjects: 'members' });
  const { id, slug } = await ok(server, lead.token, '/api/projects', 'POST', {
    name: '薪資調整',
    slug: 'payroll',
    visibility: 'private',
  }).then(async made => ({
    id: made.id as string,
    slug: (await ok(server, lead.token, '/api/projects')).items.find((p: { id: string }) => p.id === made.id)
      .slug as string,
  }));
  await ok(server, lead.token, '/api/messages', 'POST', {
    project: id,
    text: '只有這個專案看得到的內容',
    requestId: 'private-1',
    recipientIds: [],
  });

  await page.addInitScript(() => localStorage.setItem('aigile-lang', 'zh'));
  await tokenLogin(page, server, boss, '/');
  const managed = page.getByTestId('side-managed');
  await expect(managed).toContainText('可管理的其他專案（1）');
  await expect(page.locator(`[data-testid="side-project"][data-id="${id}"]`)).toHaveCount(0);
  await managed.locator('summary').click();
  await page.getByTestId('side-managed-project').click();
  await expect(page).toHaveURL(new RegExp(`/p/${slug}/`));
  await expect(page.getByTestId('managed-note')).toContainText('你以管理員身分檢視，不是成員');
  await page.locator('#desktop-navigation [data-nav="messages"]').click();
  await expect(page.getByText('只有這個專案看得到的內容').first()).toBeVisible();
  for (const nav of ['overview', 'work', 'timeline', 'inbox', 'team', 'files']) {
    await page.locator(`#desktop-navigation [data-nav="${nav}"]`).click();
    await expect(page).toHaveURL(new RegExp(`/p/${slug}/${nav}`));
    await expect(page.getByTestId('managed-note')).toBeVisible();
  }
  await page.goto(`${server.url}/p/${slug}/settings`);
  await expect(page.getByText('薪資調整').first()).toBeVisible();
  expect(errors).toEqual([]);

  await page.evaluate(() => localStorage.removeItem('aigile-switch-token'));
  await tokenLogin(page, server, other, `/p/${slug}/messages`);
  await expect(page.locator('#app')).toBeVisible();
  await expect(page.getByText('只有這個專案看得到的內容')).toHaveCount(0);
  await expect(page.getByTestId('side-managed')).toHaveCount(0);
});
