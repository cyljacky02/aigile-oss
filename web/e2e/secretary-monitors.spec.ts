import { expect } from '@playwright/test';
import { test } from './server';
import { noHScroll, ok, tokenLogin } from './settings-helpers';

test('the owner turns improvement monitors off and adjusts their thresholds in My AI', async ({
  page,
  server,
}) => {
  const token = await server.createAdmin();
  const ai = await ok(server, token, '/api/my-ais', 'POST', {
    name: 'Planner',
    runtime: 'external',
    projects: ['預設專案'],
  });
  const path = `/api/my-ais/${ai.participantId}/secretary/improvement-monitors`;
  await tokenLogin(page, server, token, '/my-ai');
  const row = page.getByTestId('ai-row');
  await row.getByRole('button', { name: /Planner/ }).click();
  await row.getByRole('button', { name: '改善建議監控' }).click();
  const dialog = page.getByRole('dialog');
  const duplicate = dialog.getByRole('group', { name: '重複工作' });
  const load = dialog.getByRole('group', { name: '負載失衡' });
  await expect(duplicate.getByRole('checkbox')).toBeChecked();
  await expect(load.getByLabel(/至少幾張未完成/)).toHaveValue('5');

  await duplicate.getByRole('checkbox').uncheck();
  await expect(duplicate.getByLabel(/標題相似度門檻/)).toBeDisabled();
  await load.getByLabel(/至少幾張未完成/).fill('8');
  await dialog.getByRole('button', { name: '儲存' }).click();
  await expect(dialog.getByRole('status')).toHaveText('已儲存');
  const saved = await ok(server, token, path, 'GET');
  expect([saved.monitors.duplicateWork.enabled, saved.monitors.loadImbalance.minOpen]).toEqual([false, 8]);
  expect(saved.monitors.bottleneck.enabled).toBe(true);

  // An out-of-range threshold cannot be saved.
  await load.getByLabel(/高於其他成員幾倍/).fill('50');
  await expect(dialog.getByRole('button', { name: '儲存' })).toBeDisabled();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await row.getByRole('button', { name: /Planner/ }).click();
  await row.getByRole('button', { name: '改善建議監控' }).click();
  await expect(duplicate.getByRole('checkbox')).not.toBeChecked();
  await expect(load.getByLabel(/至少幾張未完成/)).toHaveValue('8');
  expect(await noHScroll(page)).toBe(true);
});
