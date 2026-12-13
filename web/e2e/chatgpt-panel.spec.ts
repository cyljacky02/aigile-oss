import { expect, type Page } from '@playwright/test';
import { test, type Server } from './server';

// The ChatGPT project panel rendered the way an MCP Apps host renders it: the
// template from resources/read in a sandboxed, cross-origin iframe with the CSP
// built from its declared metadata, and every tool call proxied to the real
// MCP endpoint with the connection's token.
const issuer = 'https://aigile.example';
const project = '預設專案';
const HOST = 'https://chatgpt-host.test';
const SANDBOX = 'https://sandbox.test';
test.use({ env: { APP_URL: issuer } });

type Call = { name: string; arguments: Record<string, unknown> };

async function connect(server: Server, scope: string, { testCard = true } = {}) {
  const owner = await server.createAdmin();
  const auth = { Authorization: 'Bearer ' + owner };
  const json = async (path: string, method: string, body: unknown, token = owner) => {
    const res = await fetch(server.url + path, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(`${path} ${res.status} ${JSON.stringify(data)}`);
    return data;
  };
  const mate = await server.post('/api/join', { name: 'Mira', role: 'PG' });
  await json(`/api/participants/${mate.participant.participantId}/projects`, 'PUT', { projects: [project] });
  const ai = await server.post(
    '/api/my-ais',
    { name: 'Desk', runtime: 'external', projects: [project] },
    owner,
  );
  const sample = await server.post(
    '/api/cards',
    { project, requestId: 'sample', title: 'Owner sample' },
    owner,
  );
  const vendor = await server.post(
    '/api/cards',
    { project, requestId: 'vendor', title: 'Waiting on vendor', status: '受阻', blocker: 'Vendor quote' },
    mate.token,
  );
  await server.post(
    '/api/messages',
    { project, cardId: vendor.cardId, text: 'Vendor has not replied yet', requestId: 'm1' },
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
    scope,
    code_challenge_method: 'S256',
    code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
  });
  const { redirect } = await server.post(
    '/api/chatgpt/consent',
    {
      query: query.toString(),
      aiId: ai.participantId,
      project,
      ...(testCard ? { cardId: sample.cardId } : {}),
      decision: 'allow',
    },
    owner,
  );
  const tokens = await fetch(server.url + '/api/chatgpt/token', {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id,
      redirect_uri,
      resource,
      code: new URL(redirect).searchParams.get('code')!,
      code_verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
    }),
  });
  const access = (await tokens.json()).access_token as string;
  const rpc = async (method: string, params?: unknown) => {
    const res = await fetch(server.url + '/api/chatgpt/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + access },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return res.json();
  };
  const card = async (id: string) =>
    (await fetch(`${server.url}/api/cards/${id}`, { headers: auth })).json() as Promise<
      Record<string, unknown>
    >;
  const cards = async () =>
    (
      await (
        await fetch(
          `${server.url}/api/cards?project=${encodeURIComponent(project)}&scope=project&limit=200`,
          {
            headers: auth,
          },
        )
      ).json()
    ).items as { cardId: string; title: string }[];
  return { owner, mate, ai, sample, vendor, rpc, json, card, cards };
}

// A minimal MCP Apps host: handshake, tool input and result, tools/call proxy, link requests.
const hostPage = (locale: string) => `<!doctype html><html><body>
<iframe id="view" title="Aigile panel" src="${SANDBOX}/panel.html" sandbox="allow-scripts allow-same-origin" style="width:900px;height:1400px;border:0"></iframe>
<script>
const view = document.getElementById('view');
window.opened = []; window.context = [];
const reply = (id, body) => view.contentWindow.postMessage({ jsonrpc: '2.0', id, ...body }, '*');
const notify = (method, params) => view.contentWindow.postMessage({ jsonrpc: '2.0', method, params }, '*');
window.addEventListener('message', async event => {
  if (event.source !== view.contentWindow) return;
  const m = event.data;
  if (m.method === 'ui/initialize') return reply(m.id, { result: { protocolVersion: m.params.protocolVersion,
    hostInfo: { name: 'test-host', version: '1' }, hostCapabilities: { serverTools: {}, openLinks: {}, updateModelContext: { text: {} } },
    hostContext: { locale: '${locale}', theme: 'light', displayMode: 'inline', timeZone: 'Asia/Taipei' } } });
  if (m.method === 'ui/notifications/initialized') {
    notify('ui/notifications/tool-input', { arguments: window.panelArgs || {} });
    try { notify('ui/notifications/tool-result', await window.hostCall('aigile_project_panel', window.panelArgs || {})); }
    catch (error) { notify('ui/notifications/tool-result', { isError: true, content: [{ type: 'text', text: String(error.message) }] }); }
    return;
  }
  if (m.method === 'tools/call') {
    try { return reply(m.id, { result: await window.hostCall(m.params.name, m.params.arguments) }); }
    catch (error) { return reply(m.id, { error: { code: -32000, message: String(error.message) } }); }
  }
  if (m.method === 'ui/open-link') { window.opened.push(m.params.url); return reply(m.id, { result: {} }); }
  if (m.method === 'ui/update-model-context') { window.context.push(m.params); return reply(m.id, { result: {} }); }
});
</script></body></html>`;

async function openPanel(
  page: Page,
  rpc: (method: string, params?: unknown) => Promise<{ result?: unknown; error?: { message: string } }>,
  { locale = 'zh-TW', args = {} as Record<string, unknown>, failAfter = null as string | null } = {},
) {
  const calls: Call[] = [];
  const problems: string[] = [];
  const listed = (await rpc('resources/list')) as { result: { resources: { uri: string }[] } };
  const read = (await rpc('resources/read', { uri: listed.result.resources[0].uri })) as {
    result: { contents: { text: string; _meta: { ui: { csp: Record<string, string[]> } } }[] };
  };
  const [content] = read.result.contents;
  const csp = content._meta.ui.csp;
  const list = (key: string) => (csp[key] ?? []).join(' ');
  // Built from the declared metadata the way the MCP Apps specification describes.
  const policy = [
    "default-src 'none'",
    `script-src 'self' 'unsafe-inline' ${list('resourceDomains')}`,
    `style-src 'self' 'unsafe-inline' ${list('resourceDomains')}`,
    `img-src 'self' data: ${list('resourceDomains')}`,
    `font-src 'self' ${list('resourceDomains')}`,
    `connect-src 'self' ${list('connectDomains')}`,
    `frame-src ${list('frameDomains') || "'none'"}`,
    "object-src 'none'",
    "base-uri 'self'",
  ].join('; ');
  let fail = failAfter;
  await page.exposeFunction('hostCall', async (name: string, args: Record<string, unknown>) => {
    calls.push({ name, arguments: args });
    const out = (await rpc('tools/call', { name, arguments: args })) as {
      result?: unknown;
      error?: { message: string };
    };
    // The write reaches Aigile but its answer is lost on the way back.
    if (fail === name) {
      fail = null;
      throw new Error('connection reset');
    }
    if (out.error) throw new Error(out.error.message);
    return out.result;
  });
  await page.addInitScript(a => Object.assign(window, { panelArgs: a }), args);
  await page.route(HOST + '/**', route =>
    route.fulfill({ contentType: 'text/html', body: hostPage(locale) }),
  );
  await page.route(SANDBOX + '/**', route =>
    route.fulfill({
      contentType: 'text/html',
      headers: { 'Content-Security-Policy': policy },
      body: content.text,
    }),
  );
  page.on('console', msg => {
    if (msg.type() === 'error') problems.push(msg.text());
  });
  page.on('pageerror', error => problems.push(error.message));
  page.on('request', request => {
    if (![HOST, SANDBOX].some(origin => request.url().startsWith(origin)))
      problems.push('request ' + request.url());
  });
  await page.goto(HOST + '/host.html');
  return { frame: page.frameLocator('#view'), calls, problems };
}

test('the panel shows progress, members, cards and sources, and its writes match the text tools', async ({
  page,
  server,
}) => {
  const env = await connect(server, 'cards.read cards.write');
  const { frame, calls, problems } = await openPanel(page, env.rpc, { failAfter: 'aigile_card_create' });

  // Overview: coverage, update time and blockers from the same summary as the text tool.
  await expect(frame.getByRole('heading', { level: 1 })).toHaveText(project);
  await expect(frame.getByText('資料完整')).toBeVisible();
  await expect(frame.getByText(/專案最後更新：/)).toBeVisible();
  await expect(
    frame.getByRole('button', { name: new RegExp(`${env.vendor.cardId} Waiting on vendor`) }).first(),
  ).toBeVisible();
  const text = JSON.parse(
    (
      (await env.rpc('tools/call', { name: 'aigile_project_summary', arguments: {} })) as {
        result: { content: { text: string }[] };
      }
    ).result.content[0].text,
  );
  expect(text.complete).toBe(true);
  expect(text.blockedCount).toBe(1);
  await expect(frame.locator('.stat').filter({ hasText: '受阻' }).first()).toContainText(
    String(text.blockedCount),
  );
  // With every card read, zero and "none" are facts, not gaps.
  await expect(frame.locator('.stat b')).toHaveText(['2', '1', '1', '0', '0', '0', '0']);
  await expect(frame.getByRole('tabpanel').getByText('沒有', { exact: true })).toHaveCount(1);

  // Keyboard: arrow keys move between tabs.
  await frame.getByRole('tab', { name: '概覽' }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(frame.getByRole('tab', { name: '成員' })).toHaveAttribute('aria-selected', 'true');
  await expect(frame.getByRole('tab', { name: '成員' })).toBeFocused();
  await expect(frame.getByRole('tabpanel')).toContainText('Mira');
  await page.keyboard.press('ArrowRight');
  await expect(frame.getByRole('tab', { name: '卡片' })).toHaveAttribute('aria-selected', 'true');

  // Empty state of the filtered list.
  await frame.getByLabel('搜尋卡號或標題').fill('zzz-nothing');
  await expect(frame.getByText('沒有符合條件的卡片。')).toBeVisible();
  await frame.getByLabel('搜尋卡號或標題').fill('');

  // A card opened from the list shows its source message and links back into Aigile.
  await frame.getByRole('button', { name: new RegExp(env.vendor.cardId) }).click();
  await expect(frame.getByRole('heading', { level: 2 })).toHaveText(`${env.vendor.cardId} Waiting on vendor`);
  await expect(frame.getByText('Vendor has not replied yet')).toBeVisible();
  await frame.getByRole('button', { name: '開啟訊息來源' }).click();
  await frame.getByRole('button', { name: '在 Aigile 開啟卡片' }).click();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { opened: string[] }).opened))
    .toHaveLength(2);
  const opened = await page.evaluate(() => (window as unknown as { opened: string[] }).opened);
  expect(opened[0]).toMatch(new RegExp(`^${issuer}/p/${encodeURIComponent(project)}/messages#msg-msg_`));
  expect(opened[1]).toBe(`${issuer}/p/${encodeURIComponent(project)}/work#card/${env.vendor.cardId}`);
  await frame.getByRole('button', { name: '返回清單' }).click();

  // Create: review, then a double click on confirm; the first answer is lost, the retry writes nothing new.
  await frame.getByRole('button', { name: '新增卡片' }).click();
  await frame.getByRole('button', { name: '檢查變更' }).click();
  await expect(frame.getByText('請輸入標題。')).toBeVisible();
  await frame.getByLabel('標題', { exact: true }).fill('Panel checklist');
  await frame.getByLabel('下一步', { exact: true }).fill('Draft the list');
  await frame.getByRole('button', { name: '檢查變更' }).click();
  await expect(frame.getByText(`將在 ${project} 建立卡片：`)).toBeVisible();
  await frame.getByRole('button', { name: '確認送出' }).dblclick();
  await expect(frame.getByText(/無法連到 Aigile：connection reset/)).toBeVisible();
  await frame.getByRole('button', { name: '確認送出' }).click();
  await expect(frame.getByText(/Aigile 已處理過同一個請求，沒有重複寫入。 已寫入 Aigile：/)).toBeVisible();
  const creates = calls.filter(c => c.name === 'aigile_card_create');
  expect(creates).toHaveLength(2);
  expect(creates[1].arguments.requestId).toBe(creates[0].arguments.requestId);
  expect(creates[0].arguments.confirmed).toBe(true);
  expect((await env.cards()).filter(c => c.title === 'Panel checklist')).toHaveLength(1);
  const made = (await env.cards()).find(c => c.title === 'Panel checklist')!;
  await expect(frame.getByRole('heading', { level: 2 })).toHaveText(`${made.cardId} Panel checklist`);

  // Stale data: a newer edit in Aigile makes the panel reload and ask again.
  await frame.getByRole('button', { name: '修改' }).click();
  await frame.getByLabel('阻礙', { exact: true }).fill('Needs sign-off');
  const current = await env.card(made.cardId);
  await env.json(`/api/cards/${made.cardId}`, 'PATCH', {
    version: current.version,
    title: 'Panel checklist v2',
  });
  await frame.getByRole('button', { name: '檢查變更' }).click();
  await expect(frame.getByText(/這張卡在 Aigile 已更新/)).toBeVisible();
  await frame.getByRole('button', { name: '檢查變更' }).click();
  await expect(frame.getByText(/阻礙: — → Needs sign-off/)).toBeVisible();
  await frame.getByRole('button', { name: '確認送出' }).click();
  await expect(frame.getByText(/已寫入 Aigile：/)).toBeVisible();
  const edited = await env.card(made.cardId);
  expect(edited.title).toBe('Panel checklist v2');
  expect(edited.blocker).toBe('Needs sign-off');

  // The same edit through text gives the same card state.
  const viaText = (await env.rpc('tools/call', {
    name: 'aigile_card_create',
    arguments: {
      project,
      boardVersion: creates[0].arguments.boardVersion,
      title: 'Text checklist',
      next: 'Draft the list',
      requestId: 'text-1',
      confirmed: true,
    },
  })) as { result: { structuredContent: { cardId: string; version: number } } };
  const textCard = viaText.result.structuredContent;
  await env.rpc('tools/call', {
    name: 'aigile_card_update',
    arguments: {
      project,
      cardId: textCard.cardId,
      version: textCard.version,
      requestId: 'text-2',
      blocker: 'Needs sign-off',
      confirmed: true,
    },
  });
  // The panel's card also carries the owner's newer title edit, so its version is one higher.
  const same = (c: Record<string, unknown>) => [
    c.status,
    c.next,
    c.blocker,
    (c.createdBy as { participantId: string }).participantId,
  ];
  expect(same(await env.card(textCard.cardId))).toEqual(same(edited));

  // Comment from the panel lands once in the project group.
  await frame.getByRole('button', { name: '留言', exact: true }).click();
  await frame.getByRole('button', { name: /^@Mira·/ }).click();
  await frame.getByRole('textbox', { name: '留言' }).pressSequentially('please review');
  await frame.getByRole('button', { name: '檢查變更' }).click();
  await expect(frame.getByText(`將在 ${made.cardId} 的專案群組留言（不是私訊）：`)).toBeVisible();
  await frame.getByRole('button', { name: '確認送出' }).click();
  await expect(frame.getByText(/已在 .* 留言（訊息 msg_/)).toBeVisible();
  const comments = calls.filter(c => c.name === 'aigile_card_comment');
  expect(comments).toHaveLength(1);
  expect(String(comments[0].arguments.text)).toMatch(/^@Mira·\S+ please review$/);

  // Another member's card: the panel only previews; the owner's decision in Aigile applies it.
  await frame.getByRole('button', { name: '返回清單' }).click();
  await frame.getByRole('button', { name: new RegExp(env.vendor.cardId) }).click();
  const before = await env.card(env.vendor.cardId);
  await frame.getByRole('button', { name: '修改' }).click();
  await frame.getByLabel('下一步', { exact: true }).fill('Call the vendor');
  await frame.getByRole('button', { name: '檢查變更' }).click();
  await expect(frame.getByText(/這張卡屬於其他成員/)).toBeVisible();
  await frame.getByRole('button', { name: '確認送出' }).click();
  await expect(frame.getByText('需要主人在 Aigile 核准這項變更；在這裡點選不算核准。')).toBeVisible();
  await expect(frame.getByRole('heading', { name: '需主人核准的變更' })).toBeVisible();
  await frame.getByRole('button', { name: '查看核准結果' }).click();
  await expect(frame.getByText('狀態：等待主人決定')).toBeVisible();
  await expect(
    frame.getByText(`卡片 ${env.vendor.cardId}（版本 ${before.version as number}）`),
  ).toBeVisible();
  expect(await env.card(env.vendor.cardId)).toEqual(before);
  await frame.getByRole('button', { name: '到 Aigile 核准或拒絕' }).click();
  const lastOpened = () =>
    page.evaluate(() => (window as unknown as { opened: string[] }).opened.at(-1) ?? '');
  await expect.poll(lastOpened).toMatch(new RegExp(`^${issuer}/secretary/approval\\?id=`));
  const plan = new URL(await lastOpened());
  await env.json(`/api/secretary/approvals/${plan.searchParams.get('id')}`, 'POST', {
    decision: 'approve',
    version: Number(plan.searchParams.get('version')),
  });
  await frame.getByRole('button', { name: '查看核准結果' }).click();
  await expect(frame.getByText('主人已核准，Aigile 已執行。')).toBeVisible();
  await expect(
    frame.getByText(`結果：${env.vendor.cardId}，版本 ${(before.version as number) + 1}`),
  ).toBeVisible();
  const after = await env.card(env.vendor.cardId);
  expect(after.next).toBe('Call the vendor');
  expect(after.version).toBe((before.version as number) + 1);

  // The model is told what changed; nothing left the sandbox except through the host.
  const context = await page.evaluate(() => (window as unknown as { context: unknown[] }).context);
  expect(JSON.stringify(context)).toContain('not approved');
  expect(problems).toEqual([]);
});

test('a read-only connection, an English host and an unavailable summary', async ({ page, server }) => {
  const env = await connect(server, 'cards.read');
  const { frame, problems } = await openPanel(page, env.rpc, {
    locale: 'en-US',
    args: { cardId: env.vendor.cardId },
  });
  // Opened on one card; no write actions and an explanation instead.
  await expect(frame.getByRole('heading', { level: 2 })).toHaveText(`${env.vendor.cardId} Waiting on vendor`);
  await expect(frame.getByText('This connection is read-only; make changes in Aigile.')).toBeVisible();
  await expect(frame.getByRole('button', { name: 'Edit' })).toHaveCount(0);
  await expect(frame.getByRole('button', { name: 'Comment' })).toHaveCount(0);
  await frame.getByRole('button', { name: 'Back to list' }).click();
  await expect(frame.getByRole('button', { name: 'New card' })).toHaveCount(0);
  expect(problems).toEqual([]);

  // Summary withdrawn from the delegation: an error with the text alternative instead of stale data.
  await env.json(`/api/my-ais/${env.ai.participantId}/secretary`, 'PUT', {
    preset: 'Custom',
    actions: ['read', 'monitor'],
    projects: [project],
  });
  const second = await page.context().newPage();
  const again = await openPanel(second, env.rpc, { locale: 'en-US' });
  await expect(again.frame.getByRole('heading', { name: 'The panel could not load' })).toBeVisible();
  await expect(again.frame.getByText(/ask the Aigile secretary in text/)).toBeVisible();
  await expect(again.frame.getByText('Waiting on vendor')).toHaveCount(0);
});

test('cards withheld from ChatGPT: card counts and lists are unknown, never zero or none, in both languages', async ({
  page,
  server,
}) => {
  // A connection with a test card stops serving once cards are withheld; a real ChatGPT connection has none.
  const env = await connect(server, 'cards.read cards.write', { testCard: false });
  // A project name that differs from its id, so the title shows which one the panel uses.
  await env.json(`/api/projects/${encodeURIComponent(project)}`, 'PATCH', { name: 'Launch plan' });
  await env.json(`/api/my-ais/${env.ai.participantId}/external-sharing`, 'PUT', {
    categories: ['projects', 'messages'],
  });
  const read = (await env.rpc('tools/call', { name: 'aigile_project_summary', arguments: {} })) as {
    result: { content: { text: string }[] };
  };
  const text = JSON.parse(read.result.content[0].text) as {
    complete: boolean;
    blockedCount: number | null;
    waitingOnOwner: string[] | null;
    cards: unknown[] | null;
    gaps: { stream: string; reason: string }[];
  };
  expect(text.complete).toBe(false);
  expect(text.blockedCount).toBeNull();
  expect(text.waitingOnOwner).toBeNull();
  expect(text.cards).toBeNull();
  expect(text.gaps).toContainEqual({ stream: 'cards', reason: 'not_shared' });

  const expected = {
    'en-US': {
      incomplete: 'Incomplete data: do not conclude there are no issues',
      unknown: 'unknown',
      none: 'None',
      gap: 'Cards not shared with ChatGPT',
      members: 'Members',
      owned: 'Open cards: unknown',
      zero: '0 open cards',
    },
    'zh-TW': {
      incomplete: '資料不完整：不能據此判斷沒有問題',
      unknown: '未知',
      none: '沒有',
      gap: '卡片未分享給 ChatGPT',
      members: '成員',
      owned: '未結案卡數：未知',
      zero: '負責 0 張未結案',
    },
  };
  for (const [locale, t] of Object.entries(expected)) {
    const tab = locale === 'en-US' ? page : await page.context().newPage();
    const { frame, problems } = await openPanel(tab, env.rpc, { locale });
    // The project category is still shared: the title is its name, not its id.
    await expect(frame.getByRole('heading', { level: 1 })).toHaveText('Launch plan');
    await expect(frame.getByText(t.incomplete)).toBeVisible();
    // Every count that depends on cards is unknown, like the blocked count.
    const stats = frame.locator('.stat b');
    await expect(stats).toHaveCount(7);
    await expect(stats).toHaveText(Array(7).fill(t.unknown));
    // The blocked, waiting and recent lists say the cards are not shared instead of "none".
    const panel = frame.getByRole('tabpanel');
    await expect(panel.getByText(t.gap, { exact: true })).toHaveCount(3);
    await expect(panel.getByText(t.none, { exact: true })).toHaveCount(0);
    await frame.getByRole('tab', { name: t.members }).click();
    await expect(panel).toContainText('Mira');
    await expect(panel).toContainText(t.owned);
    await expect(panel).not.toContainText(t.zero);
    expect(problems).toEqual([]);
  }
});

test('workflows withheld from ChatGPT: who waits on the owner is unknown, never none', async ({
  page,
  server,
}) => {
  const env = await connect(server, 'cards.read cards.write', { testCard: false });
  await env.json(`/api/my-ais/${env.ai.participantId}/external-sharing`, 'PUT', {
    categories: ['projects', 'cards', 'messages'],
  });
  const read = (await env.rpc('tools/call', { name: 'aigile_project_summary', arguments: {} })) as {
    result: { content: { text: string }[] };
  };
  const text = JSON.parse(read.result.content[0].text) as {
    waitingOnOwner: string[] | null;
    gaps: { stream: string; reason: string }[];
  };
  // An approval step could wait on the owner, and steps are withheld.
  expect(text.waitingOnOwner).toBeNull();
  expect(text.gaps).toContainEqual({ stream: 'workflows', reason: 'not_shared' });
  for (const [locale, gap, none] of [
    ['en-US', 'Workflows not shared with ChatGPT', 'None'],
    ['zh-TW', '流程未分享給 ChatGPT', '沒有'],
  ]) {
    const tab = locale === 'en-US' ? page : await page.context().newPage();
    const { frame, problems } = await openPanel(tab, env.rpc, { locale });
    const panel = frame.getByRole('tabpanel');
    // Cards are shared, so the blocked list is real; only the waiting list is unknown.
    await expect(panel.getByText('Waiting on vendor').first()).toBeVisible();
    await expect(panel.getByText(gap, { exact: true })).toHaveCount(1);
    await expect(panel.getByText(none, { exact: true })).toHaveCount(0);
    expect(problems).toEqual([]);
  }
});

test('workflows in the panel: the current set and a previewed plan that only the owner can apply', async ({
  page,
  server,
}) => {
  const env = await connect(server, 'cards.read cards.write');
  await env.json(`/api/my-ais/${env.ai.participantId}/secretary`, 'PUT', {
    preset: 'Manager',
    projects: [project],
  });
  const flow = {
    id: 'delivery',
    name: 'Delivery',
    steps: [
      { id: 'dev', name: 'Build', action: 'develop', assignee: { kind: 'role', id: 'PG' }, dependsOn: [] },
      {
        id: 'ok',
        name: 'Sign-off',
        action: 'custom',
        assignee: { kind: 'role', id: 'PO' },
        dependsOn: ['dev'],
      },
    ],
  };
  const out = (await env.rpc('tools/call', {
    name: 'aigile_workflow_preview',
    arguments: { requestId: 'flow-1', flow },
  })) as { result: { structuredContent: { id: string; version: number; state: string } } };
  const plan = out.result.structuredContent;
  expect(plan.state).toBe('pending');
  const { frame, problems } = await openPanel(page, env.rpc, {
    args: { approval: { id: plan.id, version: plan.version } },
  });
  await frame.getByRole('tab', { name: '流程' }).click();
  await frame.getByRole('button', { name: '讀取流程' }).click();
  await expect(frame.getByText('這個專案沒有設定流程。')).toBeVisible();
  await frame.getByRole('button', { name: '查看核准結果' }).click();
  await expect(frame.getByText('狀態：等待主人決定')).toBeVisible();
  await expect(frame.getByText('流程版本 v0 → v1')).toBeVisible();
  await expect(frame.getByText('前置：Build')).toBeVisible();
  const read = (await env.rpc('tools/call', { name: 'aigile_workflow_read', arguments: {} })) as {
    result: { structuredContent: { revision: number } };
  };
  expect(read.result.structuredContent.revision).toBe(0);
  expect(problems).toEqual([]);
});

test('a one-request build in the panel: items, dependencies, separate approvals and costs, then each result', async ({
  page,
  server,
}) => {
  const env = await connect(server, 'cards.read cards.write');
  await env.json(`/api/my-ais/${env.ai.participantId}/secretary`, 'PUT', {
    preset: 'Manager',
    projects: [project],
  });
  const out = (await env.rpc('tools/call', {
    name: 'aigile_build_project',
    arguments: {
      requestId: 'shop',
      project: {
        name: 'Shop',
        columns: [
          { name: 'Todo', category: '待處理' },
          { name: 'Doing', category: '進行中' },
          { name: 'Done', category: '已完成' },
        ],
        includeInDelegation: true,
      },
      members: [{ name: 'ShopDev', roleKey: 'PG', duties: 'Build the cart', alsoRequested: ['billing'] }],
      cards: [{ key: 'cart', title: 'Cart page', assignee: { kind: 'member', id: 'ShopDev' } }],
    },
  })) as { result: { structuredContent: { id: string; version: number; state: string } } };
  const plan = out.result.structuredContent;
  expect(plan.state).toBe('pending');
  const { frame, problems } = await openPanel(page, env.rpc, {
    args: { approval: { id: plan.id, version: plan.version } },
  });
  await frame.getByRole('button', { name: '查看核准結果' }).click();
  await expect(frame.getByText('狀態：等待主人決定')).toBeVisible();
  await expect(frame.getByText('可執行 3 項、待另外核准 1 項、不可執行 0 項、已完成 0 項')).toBeVisible();
  await expect(
    frame.getByText('不發 Token、不啟動、不使用付費資源；另需主人決定的授權 1 項。'),
  ).toBeVisible();
  const items = frame.getByRole('list', { name: '建置項目' }).getByRole('listitem');
  await expect(items).toHaveCount(4);
  await expect(items.nth(1)).toContainText('AI 成員 ShopDev');
  await expect(items.nth(1)).toContainText('依賴：專案與看板 Shop');
  await expect(items.nth(2)).toContainText('待另外核准，本次不會執行');
  await expect(items.nth(3)).toContainText('派工 Cart page → ShopDev');
  await env.json(`/api/secretary/approvals/${plan.id}`, 'POST', {
    decision: 'approve',
    version: plan.version,
  });
  await frame.getByRole('button', { name: '查看核准結果' }).click();
  await expect(frame.getByText('狀態：已完成')).toBeVisible();
  await expect(items.nth(0)).toContainText('結果：已建立');
  await expect(items.nth(2)).toContainText('結果：未執行');
  await expect(items.nth(3)).toContainText(/結果：已建立 [A-Z]+-1/);
  expect(problems).toEqual([]);
});
