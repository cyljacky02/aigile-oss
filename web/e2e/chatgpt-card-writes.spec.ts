import { expect } from '@playwright/test';
import { test } from './server';
import { tokenLogin } from './settings-helpers';

const issuer = 'https://aigile.example';
test.use({ env: { APP_URL: issuer } });

test('write consent names the shared fields, comments and the approval limit', async ({ page, server }) => {
  const owner = await server.createAdmin();
  await server.post('/api/my-ais', { name: 'Planner', runtime: 'external', projects: ['預設專案'] }, owner);
  await tokenLogin(page, server, owner, '/my-ai');
  await page
    .getByTestId('ai-row')
    .getByRole('button', { name: /Planner/ })
    .click();
  await expect(page.getByTestId('ai-row')).toContainText('cards.write');
  const params = new URLSearchParams({
    client_id: 'https://chatgpt.com/oauth/client.json',
    redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
    resource: issuer + '/api/chatgpt/mcp',
    state: 'random',
    response_type: 'code',
    scope: 'cards.read cards.write offline_access',
    code_challenge_method: 'S256',
    code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
  });
  await page.goto(server.url + '/chatgpt/authorize?' + params);
  const main = page.getByRole('main');
  await expect(main).toContainText('留言不是私訊');
  await expect(main).toContainText('改別人的卡須另經核准');
  await expect(main).not.toContainText('只授權 ChatGPT 讀取你建立的一張隔離測試卡');
});
