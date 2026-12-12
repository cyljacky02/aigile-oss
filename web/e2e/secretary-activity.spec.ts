import { expect } from '@playwright/test';
import { test } from './server';
import { noHScroll, ok, request, tokenLogin } from './settings-helpers';

test('the owner can inspect and stop tracked work, pause and revoke', async ({ page, server }) => {
  const owner = await server.createAdmin();
  const project = '預設專案';
  const ai = await ok(server, owner, '/api/my-ais', 'POST', {
    name: 'Planner',
    runtime: 'external',
    projects: [project],
  });
  const url = `/api/my-ais/${ai.participantId}/secretary`;
  const card = await ok(server, owner, url + '/cards', 'POST', {
    project,
    title: 'private-discussion',
    requestId: 'private-id',
  });
  await tokenLogin(page, server, owner, '/my-ai');
  const row = page.getByTestId('ai-row');
  await row.getByRole('button', { name: /Planner/ }).click();
  await row.getByRole('button', { name: '祕書活動' }).click({ timeout: 3000 });
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText(card.cardId);
  await expect(dialog).not.toContainText('private-discussion');
  await dialog.getByLabel('卡號').fill(card.cardId);
  await dialog.getByRole('button', { name: '追蹤卡片' }).click();
  await expect(dialog.getByRole('button', { name: '停止' })).toBeVisible();
  await dialog.getByRole('button', { name: '暫停全部自動化' }).click();
  await expect(dialog.getByRole('button', { name: '重新檢查' })).toBeDisabled();
  await dialog.getByRole('button', { name: '恢復自動化' }).click();
  await dialog.getByRole('button', { name: '停止' }).click();
  await expect(dialog.getByRole('button', { name: '停止' })).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await noHScroll(page)).toBe(true);
  await dialog.getByRole('button', { name: '撤銷委託' }).click();
  await dialog.getByRole('button', { name: '確認撤銷' }).click();
  await expect(dialog).toContainText('secretary.revoke');
  expect((await request(server, owner, url + '/cards?project=' + encodeURIComponent(project))).status).toBe(
    403,
  );
});
