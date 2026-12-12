import { expect } from '@playwright/test';
import { test } from './server';
import { tokenLogin } from './settings-helpers';

const tunnel = 'tunnel_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const secret = 'sk-fake-not-for-display';
test.use({
  env: {
    APP_URL: 'https://127.0.0.1:1',
    CHATGPT_TUNNEL_ID: tunnel,
    CHATGPT_TUNNEL_HEALTH_PORT: '2',
    CHATGPT_DIAGNOSTIC_CALLBACK: 'https://127.0.0.1:3/diagnostic',
    CONTROL_PLANE_API_KEY: secret,
  },
});

test('My AI distinguishes a tunnel from a public URL and shows each failed check', async ({
  page,
  server,
}) => {
  const owner = await server.createAdmin();
  await server.post('/api/my-ais', { name: 'Planner', runtime: 'external', projects: ['預設專案'] }, owner);
  await tokenLogin(page, server, owner, '/my-ai');
  const row = page.getByTestId('ai-row');
  await row.getByRole('button', { name: /Planner/ }).click();
  await expect(row).toContainText('Tunnel ID: ' + tunnel);
  await expect(row).not.toContainText('Server URL:');
  await row.getByRole('button', { name: '檢查隧道連線' }).click();
  await expect(row).toContainText('隧道：未偵測到輪詢');
  await expect(row).toContainText('OAuth：無法取得授權服務資訊');
  await expect(row).toContainText('對外 HTTPS 回呼：無法連線');
  await expect(row).toContainText('事件追蹤：未就緒');
  await expect(row).not.toContainText('已連接');
  await expect(row).not.toContainText(secret);
});
