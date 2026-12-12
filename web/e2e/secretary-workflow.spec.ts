import { expect } from '@playwright/test';
import { test } from './server';
import { tokenLogin } from './settings-helpers';

const issuer = 'https://aigile.example';
test.use({ env: { APP_URL: issuer } });

test('the owner checks a ChatGPT workflow preview step by step in Aigile before it is applied', async ({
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
  const delegated = await page.request.put(`${server.url}/api/my-ais/${ai.participantId}/secretary`, {
    headers: { Authorization: 'Bearer ' + owner },
    data: { preset: 'Manager', projects: [project] },
  });
  expect(delegated.ok()).toBe(true);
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
  const flow = {
    id: 'delivery',
    name: '交付流程',
    steps: [
      {
        id: 'dev',
        name: '開發',
        action: 'develop',
        assignee: { kind: 'role', id: 'PG' },
        dependsOn: [],
        conditions: { pass: [{ id: 'c1', type: 'check', items: [{ key: 'sha' }, { key: 'tests' }] }] },
      },
      {
        id: 'qa',
        name: 'QA 審查',
        action: 'custom',
        assignee: { kind: 'role', id: 'QA' },
        dependsOn: ['dev'],
        conditions: {
          before: [{ id: 'in', type: 'require', items: [{ key: 'sha' }] }],
          pass: [{ id: 'a1', type: 'approve', who: [{ kind: 'lead' }], back: { to: 'dev', max: 2 } }],
        },
      },
    ],
  };
  const plan = await tool('aigile_workflow_preview', { requestId: 'design', flow });
  expect(plan.state).toBe('pending');
  expect(plan.text).toContain('QA 審查');
  const link = new URL(plan.reviewUrl);

  await tokenLogin(page, server, owner, link.pathname + link.search);
  const details = page.getByTestId('approval-plan');
  await expect(details).toContainText('套用工作流程');
  await expect(details.getByRole('status')).toHaveText('待你決定');
  const preview = page.getByTestId('workflow-preview');
  await expect(preview).toContainText('交付流程');
  await expect(preview).toContainText('新增流程');
  await expect(preview).toContainText('v0 → v1');
  const qa = page.getByTestId('workflow-step-qa');
  await expect(qa).toContainText('QA 審查');
  await expect(qa).toContainText('QA）');
  await expect(qa).toContainText('開發');
  await expect(qa).toContainText('版本（SHA）');
  await expect(qa).toContainText('專案負責人');
  await expect(qa).toContainText('不同意退回「開發」，最多 2 次');
  await expect(page.getByTestId('workflow-step-dev')).toContainText('測試報告');
  await expect(page.getByTestId('workflow-step-dev')).toContainText('新增');

  await page.getByRole('button', { name: '核准', exact: true }).click();
  await expect(details.getByRole('status')).toContainText('已核准');
  const done = await tool('aigile_resume_approval', { id: plan.id, version: plan.version });
  expect(done.state).toBe('completed');
  expect(done.result.revision).toBe(1);
  await page.reload();
  await expect(details.getByRole('status')).toContainText('v1');
});
