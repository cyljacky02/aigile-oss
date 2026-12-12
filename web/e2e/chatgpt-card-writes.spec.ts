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
  await expect(main).toContainText('改別人的卡須經你在 Aigile 核准');
});

test("the approval page shows the exact change to another member's card", async ({ page, server }) => {
  const owner = await server.createAdmin();
  const mate = await server.post('/api/join', { name: 'Mira', role: 'PG' });
  const project = '預設專案';
  const joined = await page.request.put(
    `${server.url}/api/participants/${mate.participant.participantId}/projects`,
    {
      headers: { Authorization: 'Bearer ' + owner },
      data: { projects: [project] },
    },
  );
  expect(joined.ok()).toBeTruthy();
  const ai = await server.post(
    '/api/my-ais',
    { name: 'Planner', runtime: 'external', projects: [project] },
    owner,
  );
  const sample = await server.post('/api/cards', { project, requestId: 'sample', title: 'Sample' }, owner);
  const theirs = await server.post(
    '/api/cards',
    { project, requestId: 'theirs', title: 'Mira card' },
    mate.token,
  );
  const resource = issuer + '/api/chatgpt/mcp';
  const client_id = 'https://chatgpt.com/oauth/client.json';
  const redirect_uri = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const query = new URLSearchParams({
    client_id,
    redirect_uri,
    resource,
    state: 'random',
    response_type: 'code',
    scope: 'cards.read cards.write',
    code_challenge_method: 'S256',
    code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
  });
  const { redirect } = await server.post(
    '/api/chatgpt/consent',
    { query: query.toString(), aiId: ai.participantId, project, cardId: sample.cardId, decision: 'allow' },
    owner,
  );
  const tokens = await page.request.post(server.url + '/api/chatgpt/token', {
    form: {
      grant_type: 'authorization_code',
      client_id,
      redirect_uri,
      resource,
      code: new URL(redirect).searchParams.get('code')!,
      code_verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
    },
  });
  const access = (await tokens.json()).access_token;
  const res = await page.request.post(server.url + '/api/chatgpt/mcp', {
    headers: { Authorization: 'Bearer ' + access },
    data: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'aigile_card_update',
        arguments: {
          project,
          cardId: theirs.cardId,
          version: theirs.version,
          requestId: 'rename',
          title: 'Renamed title',
          next: 'Review on Friday',
          confirmed: true,
        },
      },
    },
  });
  const out = (await res.json()).result.structuredContent;
  expect(out.error).toBe('APPROVAL_REQUIRED');
  const link = new URL(out.approval.reviewUrl);
  await tokenLogin(page, server, owner, link.pathname + link.search);
  const details = page.getByTestId('approval-plan');
  await expect(details).toContainText('修改其他成員的卡片');
  await expect(details).toContainText(theirs.cardId);
  await expect(details).toContainText('Renamed title');
  await expect(details).toContainText('Review on Friday');
});
