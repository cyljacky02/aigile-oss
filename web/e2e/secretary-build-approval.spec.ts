import { expect } from '@playwright/test';
import { test } from './server';
import { tokenLogin } from './settings-helpers';

const issuer = 'https://aigile.example';
test.use({ env: { APP_URL: issuer } });

test('the owner reviews a one-request project build item by item and reads each result in Aigile', async ({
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
  const plan = await tool('aigile_build_project', {
    requestId: 'shop',
    project: {
      name: '網路商店',
      columns: [
        { name: '待辦', category: '待處理' },
        { name: '開發中', category: '進行中' },
        { name: '完成', category: '已完成' },
      ],
      includeInDelegation: true,
    },
    members: [{ name: 'ShopDev', roleKey: 'PG', duties: '開發購物車', alsoRequested: ['billing'] }],
    cards: [
      { key: 'cart', title: '購物車頁', assignee: { kind: 'member', id: 'ShopDev' } },
      { key: 'ghost', title: '交給不存在的人', assignee: { kind: 'member', id: 'Nobody' } },
    ],
  });
  expect(plan.state).toBe('pending');
  const link = new URL(plan.reviewUrl);

  await tokenLogin(page, server, owner, link.pathname + link.search);
  const details = page.getByTestId('approval-plan');
  await expect(details).toContainText('一次建置新專案');
  await expect(details).toContainText('可執行 3 項、待另外核准 1 項、不可執行 1 項、已完成 0 項');
  await expect(details).toContainText('不發 Token、不啟動、不使用付費資源；另需你決定的授權 1 項。');
  const items = page.getByTestId('build-items').getByRole('listitem');
  await expect(items.nth(0)).toContainText('網路商店');
  await expect(items.nth(0)).toContainText('待辦 → 待處理');
  await expect(items.nth(0)).toContainText('這次核准後執行');
  await expect(items.nth(1)).toContainText('ShopDev');
  await expect(items.nth(1)).toContainText('依賴：專案與看板「網路商店」');
  await expect(items.nth(2)).toContainText('費用');
  await expect(items.nth(2)).toContainText('待另外核准，本次不會執行');
  await expect(items.nth(3)).toContainText('購物車頁 → ShopDev');
  await expect(items.nth(4)).toContainText('不可執行');
  await expect(items.nth(4)).toContainText('指定的成員不在這個計畫裡');
  await page.getByRole('button', { name: '核准', exact: true }).click();
  await expect(details.getByRole('status').last()).toContainText('已核准');

  const done = await tool('aigile_resume_approval', { id: plan.id, version: plan.version });
  expect(done.state).toBe('completed');
  await page.reload();
  await expect(items.nth(0).getByRole('status')).toContainText('已建立');
  await expect(items.nth(2).getByRole('status')).toContainText('未執行');
  await expect(items.nth(3).getByRole('status')).toContainText('已建立 ' + done.result.items[3].ref.cardId);
  await expect(items.nth(4).getByRole('status')).toContainText('未執行');
});
