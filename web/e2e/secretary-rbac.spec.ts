import { expect } from '@playwright/test';
import { test } from './server';
import { noHScroll, ok, request, tokenLogin } from './settings-helpers';

test('owner sees the saved delegation and effective project permissions', async ({ page, server }) => {
  const admin = await server.createAdmin();
  const ai = await ok(server, admin, '/api/my-ais', 'POST', {
    name: 'Planner',
    runtime: 'external',
    projects: ['預設專案'],
  });
  await tokenLogin(page, server, admin, '/my-ai');
  const row = page.getByTestId('ai-row');
  await row.getByRole('button', { name: /Planner/ }).click();
  await row.getByRole('button', { name: '祕書權限' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('全域預設')).toHaveValue('Assistant');
  await expect(dialog.getByLabel('包含日後新增專案')).not.toBeChecked();
  await dialog.getByRole('button', { name: '目前全部專案' }).click();
  const other = dialog.getByRole('group', { name: '第二專案', exact: true });
  await other.getByRole('combobox').selectOption('Observer');
  await dialog.getByRole('button', { name: '儲存' }).click();
  await expect(dialog.getByRole('status')).toHaveText('已儲存');
  await expect(other).toContainText('摘要');
  await expect(other).not.toContainText('建卡');
  const endpoint = `/api/my-ais/${ai.participantId}/secretary/cards`;
  const card = (project: string) =>
    request(server, admin, endpoint, 'POST', { project, requestId: project, title: 'Check' });
  expect((await card('第二專案')).status).toBe(403);
  expect((await card('預設專案')).status).toBe(201);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await row.getByRole('button', { name: /Planner/ }).click();
  await row.getByRole('button', { name: '祕書權限' }).click();
  await expect(other.getByRole('combobox')).toHaveValue('Observer');
  await other.getByRole('combobox').selectOption('Custom');
  await other.getByRole('checkbox', { name: '建卡' }).check();
  await dialog.getByRole('button', { name: '儲存' }).click();
  await expect(dialog.getByRole('status')).toHaveText('已儲存');
  expect((await card('第二專案')).status).toBe(201);
  expect(await noHScroll(page)).toBe(true);
});
