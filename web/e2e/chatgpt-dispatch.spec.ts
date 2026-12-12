import { expect } from '@playwright/test';
import { test } from './server';
import { tokenLogin } from './settings-helpers';

const issuer = 'https://aigile.example';
test.use({ env: { APP_URL: issuer } });

test('the approval page shows who receives new work and exactly what the card will say', async ({
  page,
  server,
}) => {
  const owner = await server.createAdmin();
  const mate = await server.post('/api/join', { name: 'Mira', role: 'PG' });
  const project = '預設專案';
  const joined = await page.request.put(
    `${server.url}/api/participants/${mate.participant.participantId}/projects`,
    { headers: { Authorization: 'Bearer ' + owner }, data: { projects: [project] } },
  );
  expect(joined.ok()).toBeTruthy();
  const ai = await server.post(
    '/api/my-ais',
    { name: 'Planner', runtime: 'external', projects: [project] },
    owner,
  );
  const delegated = await page.request.put(`${server.url}/api/my-ais/${ai.participantId}/secretary`, {
    headers: { Authorization: 'Bearer ' + owner },
    data: { preset: 'Coordinator', projects: [project] },
  });
  expect(delegated.ok()).toBeTruthy();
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
  const context = await tool('aigile_card_context', {});
  const mira = context.members.find((m: { name: string }) => m.name === 'Mira').mention;
  const out = await tool('aigile_dispatch_work', {
    project,
    assignee: mira,
    requestId: 'dispatch',
    title: 'Prepare the demo',
    criteria: 'Demo runs end to end',
    why: 'Mira knows the demo',
    confirmed: true,
  });
  expect(out.stage).toBe('proposed');
  const link = new URL(out.approval.reviewUrl);
  await tokenLogin(page, server, owner, link.pathname + link.search);
  const details = page.getByTestId('approval-plan');
  await expect(details).toContainText('派新工作給成員');
  await expect(details).toContainText(mira);
  await expect(details).toContainText('Prepare the demo');
  await expect(details).toContainText('Demo runs end to end');
  await expect(details).toContainText('對方接單前不算開工');
  await page.getByRole('button', { name: '核准' }).click();
  await expect(details.getByRole('status')).toContainText('已核准');
  const done = await tool('aigile_resume_approval', { id: out.approval.id, version: out.approval.version });
  expect(done.state).toBe('completed');
  await page.reload();
  await expect(details.getByRole('status')).toContainText(done.result.cardId);
  const tracked = await tool('aigile_dispatch_status', { dispatchId: out.dispatchId });
  expect(tracked.stage).toBe('notified');
  expect(tracked.started).toBe(false);
});
