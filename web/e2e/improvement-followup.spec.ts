import { expect } from '@playwright/test';
import { test } from './server';
import { ok, tokenLogin } from './settings-helpers';

const issuer = 'https://aigile.example';
test.use({ env: { APP_URL: issuer } });

test('the owner sees and approves the exact reassignment a suggestion follow-up asks for', async ({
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
  await ok(server, owner, `/api/my-ais/${ai.participantId}/secretary`, 'PUT', {
    preset: 'Manager',
    projects: [project],
  });
  // The same unowned work was opened twice.
  const first = await server.post(
    '/api/cards',
    { project, requestId: 'a', title: 'Prepare launch notes' },
    owner,
  );
  await server.post('/api/cards', { project, requestId: 'b', title: 'Prepare launch notes' }, owner);
  const me = await ok(server, owner, '/api/me');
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
    { query: query.toString(), aiId: ai.participantId, project, cardId: first.cardId, decision: 'allow' },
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
  const found = await tool('aigile_improvement_suggestions', {});
  const duplicate = found.suggestions.find((s: { monitor: string }) => s.monitor === 'duplicateWork');
  const plan = await tool('aigile_improvement_followup', {
    suggestionId: duplicate.suggestionId,
    cardId: first.cardId,
    toId: me.participantId,
    requestId: 'take-it',
  });
  expect(plan.state).toBe('pending');
  const link = new URL(plan.reviewUrl);

  await tokenLogin(page, server, owner, link.pathname + link.search);
  const details = page.getByTestId('approval-plan');
  await expect(details).toContainText('改派工作卡');
  await expect(details).toContainText(first.cardId);
  await expect(details).toContainText('Prepare launch notes');
  await expect(details).toContainText(`未指派 → ${me.name}`);
  await page.getByRole('button', { name: '核准', exact: true }).click();
  await expect(details.getByRole('status')).toContainText('已核准');
  const done = await tool('aigile_resume_approval', { id: plan.id, version: plan.version });
  expect(done.state).toBe('completed');
  const card = await ok(server, owner, `/api/cards/${first.cardId}`);
  expect(card.owner.participantId).toBe(me.participantId);
});
