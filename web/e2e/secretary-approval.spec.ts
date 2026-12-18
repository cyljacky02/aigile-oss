import { expect } from '@playwright/test';
import { test } from './server';
import { tokenLogin } from './settings-helpers';

const issuer = 'https://aigile.example';
test.use({ env: { APP_URL: issuer } });

test('the owner approves a ChatGPT preview in Aigile and the same plan resumes once', async ({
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
  const plan = await tool('aigile_propose_card', { requestId: 'launch', title: 'Launch checklist' });
  expect(plan.state).toBe('pending');
  const link = new URL(plan.reviewUrl);
  const resume = () => tool('aigile_resume_approval', { id: plan.id, version: plan.version });

  await tokenLogin(page, server, owner, link.pathname + link.search);
  const details = page.getByTestId('approval-plan');
  await expect(details).toContainText('Planner');
  await expect(details).toContainText('Launch checklist');
  await expect(details).toContainText('建立未指派工作卡');
  await expect(details.getByRole('status')).toHaveText('待你決定');
  expect((await resume()).state).toBe('pending');
  await page.getByRole('button', { name: '核准', exact: true }).click();
  await expect(details.getByRole('status')).toContainText('已核准');
  await expect(page.getByRole('button', { name: '核准', exact: true })).toHaveCount(0);

  const done = await resume();
  expect(done.state).toBe('completed');
  expect(await resume()).toEqual(done);
  await page.reload();
  await expect(details.getByRole('status')).toContainText(done.result.cardId);

  const revised = await tool('aigile_propose_card', { requestId: 'other', title: 'First wording' });
  await tool('aigile_propose_card', {
    requestId: 'other',
    title: 'Second wording',
    version: revised.version,
  });
  const stale = new URL(revised.reviewUrl);
  await page.goto(server.url + stale.pathname + stale.search);
  await expect(details).toContainText('Second wording');
  await expect(page.getByRole('alert')).toContainText('版本已變更');
  await expect(page.getByRole('button', { name: '核准', exact: true })).toHaveCount(0);
});

test('a cross-project share waits for the owner to approve the exact text in Aigile', async ({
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
  const sample = await server.post(
    '/api/cards',
    { project, requestId: 'blocked', title: 'Vendor contract', status: '受阻', blocker: 'Waiting for legal' },
    owner,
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
  const tool = async (name: string, args: Record<string, unknown>) => {
    const res = await page.request.post(server.url + '/api/chatgpt/mcp', {
      headers: { Authorization: 'Bearer ' + access },
      data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    });
    return (await res.json()).result.structuredContent;
  };
  const preview = await tool('aigile_cross_project_share_preview', {
    projects: [project],
    targetProject: project,
  });
  expect(preview.publishable).toBe(true);
  const asked = await tool('aigile_cross_project_share_publish', {
    projects: [project],
    targetProject: project,
    previewId: preview.previewId,
  });
  expect(asked.published).toBe(false);
  const link = new URL(asked.approval.reviewUrl);

  await tokenLogin(page, server, owner, link.pathname + link.search);
  const details = page.getByTestId('approval-plan');
  await expect(details).toContainText('在 Aigile 分享跨專案摘要');
  await expect(page.getByTestId('share-text')).toContainText('Waiting for legal');
  await page.getByRole('button', { name: '核准', exact: true }).click();
  await expect(details.getByRole('status')).toContainText('已核准');
  const done = await tool('aigile_resume_approval', {
    id: asked.approval.id,
    version: asked.approval.version,
  });
  expect(done.state).toBe('completed');
  expect(done.result.published).toBe(true);
});
