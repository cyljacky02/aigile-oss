import { expect } from '@playwright/test';
import { test } from './server';
import { tokenLogin } from './settings-helpers';

const issuer = 'https://aigile.example';
test.use({ env: { APP_URL: issuer } });

test('the owner reviews a project plan with its board columns in Aigile before it is created', async ({
  page,
  server,
}) => {
  const owner = await server.createAdmin();
  const project = '預設專案';
  const ai = await server.post(
    '/api/my-ais',
    { name: 'Builder', runtime: 'external', projects: [project] },
    owner,
  );
  const sample = await server.post('/api/cards', { project, requestId: 'sample', title: 'Sample' }, owner);
  const delegation = await page.request.put(server.url + `/api/my-ais/${ai.participantId}/secretary`, {
    headers: { Authorization: 'Bearer ' + owner },
    data: { preset: 'Manager', projects: [project] },
  });
  expect(delegation.ok()).toBe(true);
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
  const plan = await tool('aigile_preview_project', {
    requestId: 'launch',
    name: 'Launch',
    goal: '三月上線新官網',
    includeInDelegation: false,
    columns: [
      { name: '待辦', category: '待處理' },
      { name: '開發中', category: '進行中' },
      { name: '等 QA', category: '進行中' },
      { name: '完成', category: '已完成' },
    ],
  });
  expect(plan.state).toBe('pending');
  const link = new URL(plan.reviewUrl);

  await tokenLogin(page, server, owner, link.pathname + link.search);
  const details = page.getByTestId('approval-plan');
  await expect(details).toContainText('建立專案');
  await expect(details).toContainText('Launch');
  await expect(details).toContainText('三月上線新官網');
  const board = details.getByRole('list', { name: '看板欄位' });
  await expect(board.getByRole('listitem')).toHaveText([
    '待辦 → 待處理',
    '開發中 → 進行中',
    '等 QA → 進行中',
    '完成 → 已完成',
  ]);
  await expect(details).toContainText('不納入祕書委託');
  await expect(details).toContainText('不變更工作流程');
  await page.getByRole('button', { name: '核准', exact: true }).click();
  await expect(details.getByRole('status')).toContainText('已核准');

  // The project is kept out of the delegation, so once it exists the plan is outside the
  // connection and answers like an unknown one; the owner sees the result in Aigile.
  const done = await page.request.post(server.url + '/api/chatgpt/mcp', {
    headers: { Authorization: 'Bearer ' + access },
    data: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'aigile_resume_approval', arguments: { id: plan.id, version: plan.version } },
    },
  });
  expect((await done.json()).error).toEqual({ code: -32001, message: 'Access denied' });
  await page.reload();
  await expect(details.getByRole('status')).toContainText('專案已建立');
});
