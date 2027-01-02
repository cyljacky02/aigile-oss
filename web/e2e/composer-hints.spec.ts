// 群組輸入框送出前的提示：發到哪、誰要回覆、會叫醒誰、同名要叫誰
import { expect } from '@playwright/test';
import { call, openApp, setup } from './board-helpers';
import { react, test } from './server';

const PROJECT = '預設專案';

test('誰要回覆可切換、我的所有 AI 說明叫不叫得醒、篩選沒結果', async ({ page, server }) => {
  const s = await setup(server);
  const second = await call(server, s.token, '/api/my-ais', 'POST', {
    projects: [PROJECT],
    roleKey: 'QA',
    role: 'QA',
    name: '測試助手',
    duties: 'x',
    style: 'x',
    autonomy: 'x',
    mustConfirm: 'x',
    handoff: 'x',
  });
  const secondId = second.participantId as string;
  await openApp(page, server, '/p/main/messages');
  await expect(page.locator('#send-to')).toContainText(PROJECT);

  const input = page.locator('#input');
  await input.fill('@我的所有 AI 看一下');
  await expect(page.locator('#mine-row')).toContainText('現在叫不醒 2 隻');

  await input.fill('@程式助手 @測試助手 看一下');
  const chips = page.locator('#ask-row [data-ask-toggle]');
  await expect(chips).toHaveCount(2);
  await expect(chips.nth(0)).toHaveAttribute('aria-pressed', 'true');
  await expect(chips.nth(1)).toHaveAttribute('aria-pressed', 'false');
  await page.locator('#ask-row [data-ask-all]').click();
  await expect(chips.nth(1)).toHaveAttribute('aria-pressed', 'true');
  const [sent] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/messages') && r.request().method() === 'POST'),
    page.locator('#send').click(),
  ]);
  const message = await sent.json();
  expect(message.recipients.map((r: { participantId: string }) => r.participantId)).toEqual(
    expect.arrayContaining([s.aiId, secondId]),
  );

  await expect(page.locator('#messages')).toContainText('看一下');
  const search = page.locator('#tb-page input.msg-q:visible').first();
  await search.fill('不存在的字串');
  await expect(page.locator('#messages')).not.toContainText('看一下');
  await search.fill('');
  await expect(page.locator('#messages')).toContainText('看一下');
});

for (const lang of ['zh', 'en'] as const) {
  test(`mention picker orders and ranks members and roles (${lang})`, async ({ page, server }) => {
    test.skip(!react, 'The legacy composer has an independent mention picker');
    const { token } = await setup(server);
    const { participant } = await server.post('/api/join', { name: 'MentionMember' });
    await call(server, token, '/api/members/matrix', 'PUT', {
      changes: [{ id: participant.participantId, projects: [PROJECT] }],
    });
    for (const name of ['PGWatcher', 'WatchPG']) {
      await call(server, token, '/api/my-ais', 'POST', {
        projects: [PROJECT],
        roleKey: 'QA',
        role: 'QA',
        name,
        duties: 'x',
        style: 'x',
        autonomy: 'x',
        mustConfirm: 'x',
        handoff: 'x',
      });
    }
    await openApp(page, server, '/p/main/messages', lang);
    const input = page.locator('#input');
    const menu = page.locator('.mention-list:visible');
    const labels = menu.getByRole('option').locator('b');
    const role = (code: string) => (lang === 'en' ? `${code} (role)` : `${code}（角色）`);
    const seed = '程式助手';

    await input.fill('@');
    await expect(labels).toHaveText([
      lang === 'en' ? /^Everyone/ : /^所有人/,
      lang === 'en' ? 'All my AIs' : '我的所有 AI',
      'MentionMember',
      /^(程式助手|PGWatcher|WatchPG)$/,
      /^(程式助手|PGWatcher|WatchPG)$/,
      /^(程式助手|PGWatcher|WatchPG)$/,
      role('PG'),
      role('QA'),
    ]);
    expect(new Set((await labels.allTextContents()).slice(3, 6))).toEqual(
      new Set([seed, 'PGWatcher', 'WatchPG']),
    );

    await input.fill('@PG');
    await expect(labels).toHaveText([seed, role('PG'), 'PGWatcher', 'WatchPG']);
    const selected = menu.locator('[aria-selected="true"] b');
    await input.press('ArrowDown');
    await expect(selected).toHaveText(role('PG'));
    await input.press('ArrowUp');
    await expect(selected).toHaveText(seed);
    await input.press('Enter');
    await expect(input).toHaveValue(`@${seed} `);
    await expect(menu).toHaveCount(0);
  });
}

test('a mention menu opened before the members arrive fills in by itself', async ({ page, server }) => {
  const { token } = await setup(server);
  const { participant } = await server.post('/api/join', { name: 'MentionMember' });
  await call(server, token, '/api/members/matrix', 'PUT', {
    changes: [{ id: participant.participantId, projects: [PROJECT] }],
  });
  await openApp(page, server);
  let arrive = () => {};
  const late = new Promise<void>(done => (arrive = done));
  await page.route(
    url => url.pathname === '/api/participants',
    async route => {
      await late;
      await route.continue();
    },
  );
  await page.goto(`${server.url}/p/main/messages`);
  await page.locator('#input').fill('@');
  const names = page.locator('.mention-list:visible').getByRole('option').locator('b');
  await expect(names).toHaveCount(1);
  arrive();
  await expect(names.filter({ hasText: 'MentionMember' })).toBeVisible();
});

test('moving away from @ while the members arrive closes the menu and keeps the text', async ({
  page,
  server,
}) => {
  await setup(server);
  await openApp(page, server);
  let arrive = () => {};
  const late = new Promise<void>(done => (arrive = done));
  await page.route(
    url => url.pathname === '/api/participants',
    async route => {
      await late;
      await route.continue();
    },
  );
  await page.goto(`${server.url}/p/main/messages`);
  const input = page.locator('#input');
  await input.fill('Hello @');
  await expect(page.locator('.mention-list:visible')).toBeVisible();
  await input.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(0, 0));
  arrive();
  await expect(page.locator('.mention-list:visible')).toHaveCount(0);
  await expect(input).toHaveValue('Hello @');
});
