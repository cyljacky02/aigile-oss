import { expect } from '@playwright/test';
import { test } from './server';
import { tokenLogin, noHScroll } from './settings-helpers';

test('workspace and owner sharing controls stay separate', async ({ page, server }) => {
  const admin = await server.createAdmin();
  await server.post('/api/my-ais', { name: 'Planner', runtime: 'external', projects: ['預設專案'] }, admin);
  await tokenLogin(page, server, admin, '/my-ai');
  const dialog = page.getByRole('dialog');
  await page.getByRole('button', { name: '工作區外部分享政策' }).click({ timeout: 5000 });
  await expect(dialog.getByLabel('附件', { exact: true })).not.toBeChecked();
  await dialog.getByLabel('卡片', { exact: true }).uncheck();
  await dialog.getByRole('button', { name: '儲存' }).click();
  await expect(dialog.getByRole('status')).toHaveText('已儲存');
  await dialog.getByRole('button', { name: '關閉', exact: true }).last().click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page
    .getByTestId('ai-row')
    .getByRole('button', { name: /Planner/ })
    .click();
  await page.getByRole('button', { name: '代理分享範圍' }).click();
  await expect(dialog.getByLabel('卡片', { exact: true })).toBeChecked();
  const effective = dialog.getByTestId('sharing-effective');
  await expect(effective).toContainText('預設專案');
  await expect(effective).not.toContainText('卡片');
  await dialog.getByLabel('群組訊息', { exact: true }).uncheck();
  await dialog.getByRole('button', { name: '儲存' }).click();
  await expect(dialog.getByRole('status')).toHaveText('已儲存');
  await expect(effective).not.toContainText('群組訊息');
  expect(await noHScroll(page)).toBe(true);
  await page.goto(server.url + '/chatgpt/authorize?state=preview');
  await expect(page.getByRole('main')).toContainText('不保證');
  await page.getByLabel('測試卡號').fill('MAIN-1');
  await expect(page.getByRole('button', { name: '同意並連接' })).toBeDisabled();
  await expect(page.getByRole('main')).toContainText('沒有可授權的測試卡專案');
  await expect(page.getByRole('option', { name: '預設專案' })).toHaveCount(0);
});
