import { expect } from '@playwright/test';
import { test } from './server';
import { noHScroll, ok, tokenLogin } from './settings-helpers';

test('owner confirms and revokes a standing assignment in My AI', async ({ page, server }) => {
  const token = await server.createAdmin();
  const project = '預設專案';
  const ai = await ok(server, token, '/api/my-ais', 'POST', {
    name: 'Planner',
    runtime: 'external',
    projects: [project],
  });
  await ok(server, token, `/api/my-ais/${ai.participantId}/secretary`, 'PUT', {
    projects: [project],
    preset: 'Coordinator',
  });
  await tokenLogin(page, server, token, '/my-ai');
  const row = page.getByTestId('ai-row');
  await row.getByRole('button', { name: /Planner/ }).click();
  await row.getByRole('button', { name: '祕書權限' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('適用工作').fill('Bug');
  await dialog.getByLabel('可指派對象').selectOption({ index: 1 });
  await dialog.getByRole('button', { name: '確認持續授權' }).click();
  await expect(dialog.getByText(/Bug.*生效中/)).toBeVisible();
  await dialog.getByRole('button', { name: '撤銷授權' }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(dialog.getByText(/Bug.*已撤銷/)).toBeVisible();
  expect(await noHScroll(page)).toBe(true);
});
