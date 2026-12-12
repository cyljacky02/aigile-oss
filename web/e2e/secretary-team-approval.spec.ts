import { expect } from '@playwright/test';
import { test } from './server';
import { tokenLogin } from './settings-helpers';

const issuer = 'https://aigile.example';
test.use({ env: { APP_URL: issuer } });

test('the owner reviews a planned AI team in Aigile; members appear without tokens', async ({
  page,
  server,
}) => {
  const owner = await server.createAdmin();
  const project = '預設專案';
  const ai = await server.post(
    '/api/my-ais',
    { name: 'Planner', runtime: 'external', projects: [project] },
    owner,
  );
  const delegate = await page.request.put(server.url + `/api/my-ais/${ai.participantId}/secretary`, {
    headers: { Authorization: 'Bearer ' + owner },
    data: { preset: 'Manager', projects: [project] },
  });
  expect(delegate.ok()).toBe(true);
  const sample = await server.post('/api/cards', { project, requestId: 'sample', title: 'Sample' }, owner);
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
  const tool = async (name: string, args: Record<string, unknown>) => {
    const res = await page.request.post(server.url + '/api/chatgpt/mcp', {
      headers: { Authorization: 'Bearer ' + access },
      data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    });
    return (await res.json()).result.structuredContent;
  };
  const plan = await tool('aigile_propose_ai_team', {
    requestId: 'team',
    members: [
      {
        name: 'FrontendAI',
        roleKey: 'PG',
        duties: 'Build the checkout UI',
        handoff: 'Hand screens to QA',
        alsoRequested: ['credentials', 'launch'],
      },
      { name: 'Ghost', roleKey: 'ZZZ', duties: 'Undefined role' },
    ],
  });
  expect(plan.state).toBe('pending');
  const link = new URL(plan.reviewUrl);

  await tokenLogin(page, server, owner, link.pathname + link.search);
  const details = page.getByTestId('approval-plan');
  await expect(details).toContainText('建立 AI 成員');
  await expect(details).toContainText('王小明');
  const members = page.getByTestId('team-members');
  await expect(members.getByRole('listitem').first()).toContainText('FrontendAI');
  await expect(members.getByRole('listitem').first()).toContainText('Build the checkout UI');
  await expect(members.getByRole('listitem').first()).toContainText('核准後建立');
  await expect(members.getByRole('listitem').first()).toContainText('金鑰或 Token、啟動執行環境');
  await expect(members.getByRole('listitem').nth(1)).toContainText('不會建立');
  await expect(members.getByRole('listitem').nth(1)).toContainText('角色未定義');
  await expect(details).toContainText('不會發出 Token 或金鑰');
  await page.getByRole('button', { name: '核准', exact: true }).click();
  await expect(details.getByRole('status')).toContainText('已核准');

  const done = await tool('aigile_resume_approval', { id: plan.id, version: plan.version });
  expect(done.state).toBe('completed');
  expect(done.result.memberIds).toHaveLength(1);
  await page.reload();
  await expect(details.getByRole('status')).toContainText('AI 成員 1');
  const list = await page.request.get(server.url + '/api/my-ais', {
    headers: { Authorization: 'Bearer ' + owner },
  });
  const created = (await list.json()).items.find((a: { name: string }) => a.name === 'FrontendAI');
  expect(created.awaitingSetup).toBe(true);
  expect(created.token).toBeUndefined();
});
