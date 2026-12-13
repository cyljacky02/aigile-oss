import { expect } from '@playwright/test';
import { openDb, test } from './server';
import { noHScroll, ok, tokenLogin } from './settings-helpers';

test('owner turns cloud agent backup on with an explicit cost authorization, then off', async ({
  page,
  server,
}) => {
  const token = await server.createAdmin();
  const project = '預設專案';
  const secretary = await ok(server, token, '/api/my-ais', 'POST', {
    name: 'Planner',
    runtime: 'external',
    projects: [project],
  });
  await ok(server, token, `/api/my-ais/${secretary.participantId}/secretary`, 'PUT', {
    projects: [project],
    preset: 'Assistant',
  });
  // A tested model setup, written directly: no model endpoint is called.
  const db = openDb(server);
  try {
    db.prepare(
      `INSERT INTO model_connections (id, project, name, kind, url, key_enc, key_last4, models, status, created_at, updated_at)
      VALUES ('mc_e2e', ?, 'Team key', 'openai', 'https://api.openai.com/v1', '', '', '["fake-1"]', 'ok', 'x', 'x')`,
    ).run(project);
  } finally {
    db.close();
  }
  await ok(server, token, '/api/my-ais', 'POST', {
    runtime: 'cloud',
    connectionId: 'mc_e2e',
    model: 'fake-1',
    project,
    roleKey: 'PO',
    role: 'PO',
    name: 'Standby',
    duties: 'x',
    style: 'x',
    autonomy: 'x',
    mustConfirm: 'x',
    handoff: 'x',
  });
  await tokenLogin(page, server, token, '/my-ai');
  const row = page.getByTestId('ai-row').filter({ hasText: 'Planner' });
  await row.getByRole('button', { name: /Planner/ }).click();
  await row.getByRole('button', { name: '祕書權限' }).click();
  const backup = page.getByRole('dialog').getByTestId('secretary-backup');
  await expect(backup.getByText('未開啟')).toBeVisible();
  await backup.getByLabel('指定雲端代理').selectOption({ label: 'Standby · 預設專案' });
  await expect(backup.getByText(/Team key.*fake-1.*20 次工具.*50000 token/)).toBeVisible();
  const enable = backup.getByRole('button', { name: '開啟備援' });
  await expect(enable).toBeDisabled();
  await backup.getByLabel('我授權這位雲端代理接手時使用專案的模型金鑰，產生上述條件內的額外費用').check();
  await enable.click();
  await expect(backup.getByText(/Standby.*每天最多接手 3 次.*生效中/)).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await noHScroll(page)).toBe(true);
  await backup.getByRole('button', { name: '關閉備援' }).click();
  await expect(backup.getByText('未開啟')).toBeVisible();
});
