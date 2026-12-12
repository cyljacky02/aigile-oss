import { expect } from '@playwright/test';
import { test } from './server';
import { tokenLogin } from './settings-helpers';

const issuer = 'https://aigile.example';
test.use({ env: { APP_URL: issuer } });

test('consent shares one test number and the owner can disconnect in My AI', async ({ page, server }) => {
  const owner = await server.createAdmin();
  const project = '預設專案';
  await server.post('/api/my-ais', { name: 'Planner', runtime: 'external', projects: [project] }, owner);
  const card = await server.post('/api/cards', { project, requestId: 'sample', title: 'Sample' }, owner);
  await tokenLogin(page, server, owner, '/my-ai');
  const open = () =>
    page
      .getByTestId('ai-row')
      .getByRole('button', { name: /Planner/ })
      .click();
  await open();
  const resource = issuer + '/api/chatgpt/mcp';
  await expect(page.getByTestId('ai-row')).toContainText(resource);
  const client_id = 'https://chatgpt.com/oauth/client.json';
  const redirect_uri = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const params = new URLSearchParams({
    client_id,
    redirect_uri,
    resource,
    state: 'random',
    response_type: 'code',
    scope: 'cards.read events.subscribe offline_access',
    code_challenge_method: 'S256',
    code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
  });
  await page.route(redirect_uri + '**', route => route.fulfill({ body: 'Callback' }));
  const response = await page.goto(server.url + '/chatgpt/authorize?' + params);
  expect(response?.headers()['content-security-policy']).toContain("form-action 'self' https://chatgpt.com");
  await expect(page.getByRole('main')).toContainText('不保證');
  await page.getByLabel('測試卡號').fill(card.cardId);
  await page.getByRole('button', { name: '同意並連接' }).click();
  await page.waitForURL(redirect_uri + '**');
  const code = new URL(page.url()).searchParams.get('code')!;
  const exchange = await page.request.post(server.url + '/api/chatgpt/token', {
    form: {
      grant_type: 'authorization_code',
      client_id,
      redirect_uri,
      resource,
      code,
      code_verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
    },
  });
  expect(exchange.ok()).toBeTruthy();
  await page.goto(server.url + '/my-ai');
  await open();
  await expect(page.getByTestId('ai-row')).toContainText('已連接');
  // Lookup and tracking are shown separately; a working lookup is not tracking.
  const tracking = page.getByTestId('secretary-tracking');
  await expect(tracking).toContainText('查詢能力：可查詢');
  await expect(tracking).toContainText('追蹤能力：事件追蹤：尚未訂閱');
  await page.getByRole('button', { name: '解除連接' }).click();
  await expect(page.getByTestId('ai-row')).toContainText('未連接');
});
