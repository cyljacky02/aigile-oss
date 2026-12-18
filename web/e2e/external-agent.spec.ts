import { expect } from '@playwright/test';
import { test } from './server';
import { noHScroll, ok, tokenLogin } from './settings-helpers';

test('create, reopen and disable an external agent without a local or cloud connection', async ({
  page,
  server,
}) => {
  const admin = await server.createAdmin();
  const owner = await server.post('/api/join', { name: 'PlannerOwner', role: 'PG' });
  const id = owner.participant.participantId;
  await ok(server, admin, '/api/participants/' + id + '/projects', 'PUT', {
    projects: ['預設專案', '第二專案'],
  });
  await ok(server, admin, '/api/members/matrix', 'PUT', { changes: [{ id, readOnlyIn: ['第二專案'] }] });
  await tokenLogin(page, server, owner.token, '/my-ai');
  await page.getByTestId('ai-new').click();
  await page.getByRole('radio', { name: /外部代理/ }).click();
  const form = page.getByRole('dialog');
  await expect(form).toContainText('PlannerOwner');
  await expect(form).toContainText('預設工作區');
  await expect(form.getByRole('checkbox')).toHaveCount(1);
  await form.getByRole('checkbox', { name: '預設專案' }).check();
  await form.getByRole('textbox', { name: '代理名稱' }).fill('Planner');
  await expect(form.getByRole('textbox')).toHaveCount(1);
  await page.getByTestId('ai-save').click();
  await expect(form).toHaveCount(0);
  const row = page.getByTestId('ai-row');
  await expect(row).toContainText('未連接');
  await page.reload();
  await row.getByRole('button', { name: /Planner/ }).click();
  await expect(row).toContainText('PlannerOwner');
  await expect(row).toContainText('預設工作區');
  await expect(row).toContainText('預設專案');
  await expect(row).not.toContainText(/待命|Token|啟動|第二專案/);
  await row.getByRole('button', { name: '停用' }).click();
  await page.getByRole('button', { name: '停用這隻 AI' }).click();
  await expect(row).toContainText('已停用');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(row).toContainText('已停用');
  await row.getByRole('button', { name: /Planner/ }).click();
  await row.getByRole('button', { name: '重新啟用' }).click();
  await expect(row).toContainText('未連接');
  expect(await noHScroll(page)).toBe(true);
});
