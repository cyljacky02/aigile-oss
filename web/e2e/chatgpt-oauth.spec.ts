import { expect } from '@playwright/test';
import { test } from './server';
import { tokenLogin } from './settings-helpers';

const issuer = 'https://aigile.example';
test.use({ env: { APP_URL: issuer } });

test('consent lists the projects the connection serves and the owner can disconnect in My AI', async ({
  page,
  server,
}) => {
  const owner = await server.createAdmin();
  const project = '預設專案';
  await server.post('/api/my-ais', { name: 'Planner', runtime: 'external', projects: [project] }, owner);
  const card = await server.post('/api/cards', { project, requestId: 'sample', title: 'Sample' }, owner);
  await tokenLogin(page, server, owner, '/my-ai');
  const open = () =>
    page
      .getByTestId('ai-row')
      .getByRole('button', { name: /Planner/ })
      .click();
  await open();
  const resource = issuer + '/api/chatgpt/mcp';
  await expect(page.getByTestId('ai-row')).toContainText(resource);
  const client_id = 'https://chatgpt.com/oauth/client.json';
  const redirect_uri = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const params = new URLSearchParams({
    client_id,
    redirect_uri,
    resource,
    state: 'random',
    response_type: 'code',
    scope: 'cards.read events.subscribe offline_access',
    code_challenge_method: 'S256',
    code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
  });
  await page.route(redirect_uri + '**', route => route.fulfill({ body: 'Callback' }));
  const response = await page.goto(server.url + '/chatgpt/authorize?' + params);
  expect(response?.headers()['content-security-policy']).toContain("form-action 'self' https://chatgpt.com");
  await expect(page.getByRole('main')).toContainText('不保證');
  // No card number is asked for; the page lists every project the connection will serve.
  await expect(page.getByLabel('測試卡號')).toHaveCount(0);
  await expect(page.getByTestId('consent-projects')).toContainText(project);
  await page.getByRole('button', { name: '同意並連接' }).click();
  await page.waitForURL(redirect_uri + '**');
  const code = new URL(page.url()).searchParams.get('code')!;
  const exchange = await page.request.post(server.url + '/api/chatgpt/token', {
    form: {
      grant_type: 'authorization_code',
      client_id,
      redirect_uri,
      resource,
      code,
      code_verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
    },
  });
  expect(exchange.ok()).toBeTruthy();
  await page.goto(server.url + '/my-ai');
  await open();
  await expect(page.getByTestId('ai-row')).toContainText('已連接');
  await expect(page.getByTestId('connection-projects')).toContainText(project);
  // Without a tunnel, event tracking readiness comes from the real callback and names the
  // reason; lookups stay connected. A refused callback's shape is the server's
  // (scripts/chatgpt-events-test.js); ChatGPT callbacks cannot be reached from this test.
  await expect(page.getByTestId('callback-readiness')).toContainText('事件追蹤：未就緒（尚未驗證回呼）');
  await page.route('**/api/my-ais', async route => {
    const live = await (await route.fetch()).json();
    for (const item of live.items) {
      if (item.external?.eventTracking) {
        item.external.eventTracking = {
          ready: false,
          reason: 'outbound_refused',
          detail: 500,
          checkedAt: new Date().toISOString(),
        };
      }
    }
    await route.fulfill({ json: live });
  });
  await page.reload();
  await open();
  await expect(page.getByTestId('callback-readiness')).toContainText(
    '事件追蹤：未就緒（對外回呼遭拒） · HTTP 500',
  );
  await expect(page.getByTestId('ai-row')).toContainText('已連接');
  await page.unroute('**/api/my-ais');
  // Lookup and tracking are shown separately; a working lookup is not tracking.
  const tracking = page.getByTestId('secretary-tracking');
  await expect(tracking).toContainText('查詢能力：可查詢');
  await expect(tracking).toContainText('追蹤能力：事件追蹤：尚未訂閱');
  // Web Work and a dot share one task but are reminded and read separately. The shape is the
  // server's (scripts/shared-tasks-test.js); ChatGPT callbacks cannot be reached from this test.
  const at = new Date().toISOString();
  await page.route('**/secretary/tracking', async route => {
    const live = await (await route.fetch()).json();
    const sub = (id: string, surface: string) => ({
      id,
      surface,
      event: 'aigile.blocked_cards',
      projects: [project],
      state: 'active',
      endReason: null,
      startedAt: at,
      renewedAt: at,
      refreshBefore: at,
      endedAt: null,
      lastSentAt: at,
      lastStatus: 200,
    });
    await route.fulfill({
      json: {
        ...live,
        tracking: { ...live.tracking, active: 2 },
        subscriptions: [sub('sub_w', 'work'), sub('sub_d', 'dot')],
        alerts: [
          {
            alertId: 'alert-1',
            project,
            cardId: card.cardId,
            state: 'processed',
            blockedSince: at,
            acceptedAt: at,
            readAt: at,
            resolvedAt: null,
            task: { state: 'in_progress', surface: 'dot' },
            surfaces: [
              { subscriptionId: 'sub_w', surface: 'work', delivery: 'notified', readAt: at },
              { subscriptionId: 'sub_d', surface: 'dot', delivery: 'failed', readAt: null },
            ],
          },
        ],
      },
    });
  });
  // Catch-up report: every eligible event counts; catch-up completions are shown apart.
  // The shape is the server's (scripts/event-recovery-test.js).
  await expect(page.getByTestId('secretary-recovery')).toHaveCount(0);
  await page.route('**/secretary/recovery', async route => {
    const live = await (await route.fetch()).json();
    expect(live.totals.events).toBe(0);
    const item = (itemId: string, result: string, reason: string | null, extra = {}) => ({
      kind: 'alert',
      itemId,
      project,
      cardId: card.cardId,
      result,
      reason,
      renotified: 0,
      ownerRemindedAt: null,
      ...extra,
    });
    await route.fulfill({
      json: {
        ...live,
        totals: { events: 3, delivered: 2, readBack: 2, results: { completed: 1, recovered: 1, open: 1 } },
        items: [
          item('alert-a', 'completed', null),
          item('alert-b', 'recovered', null, { renotified: 1 }),
          item('alert-c', 'open', 'no_follow_up', { renotified: 1, ownerRemindedAt: at }),
        ],
      },
    });
  });
  await page.reload();
  await open();
  const recovery = page.getByTestId('secretary-recovery');
  await expect(recovery).toContainText('事件 3 · 已送達 2 · 已查回 2 · 正常完成 1 · 補查完成 1 · 尚未完成 1');
  await expect(page.getByTestId('recovery-item').nth(1)).toContainText('補查完成 · 已重新通知祕書');
  await expect(page.getByTestId('recovery-item').nth(2)).toContainText('未完成（已送達但沒有後續動作）');
  await expect(page.getByTestId('recovery-item').nth(2)).toContainText('已提醒你');
  await page.unroute('**/secretary/recovery');
  await expect(page.getByTestId('tracking-subscription')).toHaveCount(2);
  await expect(page.getByTestId('tracking-subscription').first()).toContainText('Web Work');
  await expect(page.getByTestId('tracking-subscription').last()).toContainText('dots');
  const alert = page.getByTestId('tracking-alert');
  await expect(alert).toContainText('任務：處理中（dots）');
  await expect(alert).toContainText('Web Work：已通知、已讀');
  await expect(alert).toContainText('dots：通知失敗');
  await page.unroute('**/secretary/tracking');
  await page.getByRole('button', { name: '解除連接' }).click();
  await expect(page.getByTestId('ai-row')).toContainText('未連接');
});
