import { expect } from '@playwright/test';
import { test } from './server';
import { noHScroll, ok, tokenLogin } from './settings-helpers';

test('the owner previews, creates, pauses, edits and deletes a standing rule in My AI', async ({
  page,
  server,
}) => {
  const token = await server.createAdmin();
  const project = '預設專案';
  const ai = await ok(server, token, '/api/my-ais', 'POST', {
    name: 'Planner',
    runtime: 'external',
    projects: [project],
  });
  const rules = `/api/my-ais/${ai.participantId}/secretary/rules`;
  await tokenLogin(page, server, token, '/my-ai');
  const row = page.getByTestId('ai-row');
  await row.getByRole('button', { name: /Planner/ }).click();
  await row.getByRole('button', { name: '長期管理規則' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('尚無規則');
  await dialog.getByRole('button', { name: '新增規則' }).click();

  // An unknown time zone is a question for the owner, not a guess.
  await dialog.getByLabel('時區').fill('Taipei');
  await dialog.getByRole('button', { name: '預覽' }).click();
  await expect(dialog.getByRole('alert')).toContainText('時區');
  await expect(dialog.getByRole('button', { name: '確認建立' })).toBeDisabled();

  await dialog.getByLabel('時區').fill('Asia/Taipei');
  await dialog.getByLabel('規則名稱（選填）').fill('Morning digest');
  await dialog.getByRole('button', { name: '預覽' }).click();
  const preview = dialog.getByTestId('rule-preview');
  await expect(preview).toContainText('Morning digest');
  await expect(preview).toContainText('週一、週二、週三、週四、週五 09:00 (Asia/Taipei)');
  await expect(preview).toContainText('通知我（Aigile）');
  await expect(preview).toContainText('逾時通知我');
  await expect(preview).toContainText(/接下來：\d{4}-\d{2}-\d{2} 09:00/);
  await dialog.getByRole('button', { name: '確認建立' }).click();

  const rule = dialog.getByTestId('rule-row');
  await expect(rule).toContainText('Morning digest');
  await expect(rule).toContainText('生效中');
  await expect(rule).toContainText(/下次執行：\d{4}-\d{2}-\d{2} 09:00/);
  await rule.getByRole('button', { name: '暫停' }).click();
  await expect(rule).toContainText('已暫停');
  await rule.getByRole('button', { name: '恢復' }).click();
  await expect(rule).toContainText('生效中');

  await rule.getByRole('button', { name: '修改' }).click();
  await dialog.getByLabel('時間').fill('10:30');
  await dialog.getByRole('button', { name: '預覽' }).click();
  await expect(preview).toContainText('10:30 (Asia/Taipei)');
  await dialog.getByRole('button', { name: '確認修改' }).click();
  await expect(rule).toContainText('10:30 (Asia/Taipei)');
  const saved = await ok(server, token, rules, 'GET');
  expect(
    saved.items.map((r: { trigger: { time: string }; status: string }) => [r.trigger.time, r.status]),
  ).toEqual([['10:30', 'active']]);

  await page.setViewportSize({ width: 390, height: 844 });
  expect(await noHScroll(page)).toBe(true);
  await rule.getByRole('button', { name: '刪除' }).click();
  await dialog.getByRole('button', { name: '確認刪除' }).click();
  await expect(dialog).toContainText('尚無規則');
  expect((await ok(server, token, rules, 'GET')).items).toEqual([]);
});
