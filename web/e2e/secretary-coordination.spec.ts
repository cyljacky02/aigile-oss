import { expect } from '@playwright/test';
import { test } from './server';
import { noHScroll, tokenLogin } from './settings-helpers';

const issuer = 'https://aigile.example';
test.use({ env: { APP_URL: issuer } });

test('My AI shows a contradiction question with reply, acceptance and owner approval kept apart', async ({
  page,
  server,
}) => {
  const owner = await server.createAdmin();
  const mate = await server.post('/api/join', { name: 'Mira', role: 'PG' });
  const project = '預設專案';
  const auth = (token: string) => ({ Authorization: 'Bearer ' + token });
  const joined = await page.request.put(
    `${server.url}/api/participants/${mate.participant.participantId}/projects`,
    { headers: auth(owner), data: { projects: [project] } },
  );
  expect(joined.ok()).toBeTruthy();
  const ai = await server.post(
    '/api/my-ais',
    { name: 'Planner', runtime: 'external', projects: [project] },
    owner,
  );
  const delegated = await page.request.put(`${server.url}/api/my-ais/${ai.participantId}/secretary`, {
    headers: auth(owner),
    data: { preset: 'Coordinator', projects: [project] },
  });
  expect(delegated.ok()).toBeTruthy();
  // Mira's card is formally blocked; Mira only comments that it is resolved.
  const card = await server.post(
    '/api/cards',
    {
      project,
      requestId: 'vendor',
      title: 'Vendor API',
      status: '進行中',
      ownerId: mate.participant.participantId,
    },
    owner,
  );
  const current = await (
    await page.request.get(`${server.url}/api/cards/${card.cardId}`, { headers: auth(mate.token) })
  ).json();
  const blocked = await page.request.patch(`${server.url}/api/cards/${card.cardId}`, {
    headers: auth(mate.token),
    data: { status: '受阻', blocker: 'Waiting for credentials', version: current.version },
  });
  expect(blocked.ok()).toBeTruthy();
  await server.post(
    '/api/messages',
    { project, cardId: card.cardId, text: '已解除', requestId: 'said' },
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
    { query: query.toString(), aiId: ai.participantId, project, cardId: card.cardId, decision: 'allow' },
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
    const res = await page.request.post(resource.replace(issuer, server.url), {
      headers: auth(access),
      data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    });
    return (await res.json()).result.structuredContent;
  };
  const found = await tool('aigile_anomalies', {});
  const contradiction = found.anomalies.find((a: { monitor: string }) => a.monitor === 'contradiction');
  expect(contradiction.cardId).toBe(card.cardId);
  const asked = await tool('aigile_coordination_ask', { anomalyId: contradiction.anomalyId });
  expect(asked.stage).toBe('asked');
  await server.post(
    '/api/messages',
    { project, cardId: card.cardId, text: '對，已經解除了', requestId: 'reply' },
    mate.token,
  );

  await tokenLogin(page, server, owner, '/my-ai');
  const row = page.getByTestId('ai-row');
  await row.getByRole('button', { name: /Planner/ }).click();
  const coordination = row.getByTestId('secretary-coordination');
  const ask = coordination.getByTestId('coordination-ask');
  await expect(ask).toContainText(card.cardId);
  await expect(ask).toContainText('資訊矛盾');
  await expect(ask).toContainText('Mira');
  await expect(ask).toContainText('已回覆');
  await expect(ask.getByTestId('ask-accepted')).toContainText('接單：—');
  await expect(ask.getByTestId('ask-replied')).not.toContainText('—');
  await expect(ask.getByTestId('ask-approval')).toContainText('待你核准：—');
  // The card itself is unchanged: still blocked.
  const after = await (
    await page.request.get(`${server.url}/api/cards/${card.cardId}`, { headers: auth(owner) })
  ).json();
  expect(after.status).toBe('受阻');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await row.getByRole('button', { name: /Planner/ }).click();
  await expect(coordination.getByTestId('coordination-ask')).toContainText('已回覆');
  expect(await noHScroll(page)).toBe(true);
});
