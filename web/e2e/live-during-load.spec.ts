// 第一次讀取還沒回來時，別人就改了資料：讀完要再更新，不能等十幾秒後的輪詢
import { expect, type Page } from '@playwright/test';
import { call, openApp, requestId, setup } from './board-helpers';
import { test } from './server';

const PROJECT = '預設專案';

/** 讓第一次的回應晚到：內容是改之前讀的。回傳放行的函式和「已經讀好」 */
async function holdFirst(page: Page, path: string) {
  let release = () => {};
  const held = new Promise<void>(done => (release = done));
  let isRead = () => {};
  const read = new Promise<void>(done => (isRead = done));
  let count = 0;
  await page.route(
    url => url.pathname === path,
    async route => {
      if (count++) return route.continue();
      const response = await route.fetch();
      isRead();
      await held;
      await route.fulfill({ response });
    },
  );
  return { release, read };
}
const live = (page: Page) => page.waitForResponse(response => response.url().endsWith('/api/live'));

test('a message sent while the messages load appears right after', async ({ page, server }) => {
  const s = await setup(server);
  await openApp(page, server);
  const { release, read } = await holdFirst(page, '/api/messages');
  const connected = live(page);
  await page.goto(`${server.url}/p/main/messages`);
  await Promise.all([read, connected]);
  // 打到一半的字不能因為更新而不見
  await page.locator('#input').fill('My draft @');
  await call(server, s.ai, '/api/messages', 'POST', {
    requestId: requestId(),
    project: PROJECT,
    text: 'Sent while loading',
  });
  await page.waitForTimeout(500);
  release();
  await expect(page.locator('#messages')).toContainText('Sent while loading', { timeout: 4000 });
  await expect(page.locator('#input')).toHaveValue('My draft @');
});

test('a card created while the board loads appears right after', async ({ page, server }) => {
  const s = await setup(server);
  await openApp(page, server);
  const { release, read } = await holdFirst(page, '/api/cards');
  const connected = live(page);
  await page.goto(`${server.url}/p/main/work`);
  await Promise.all([read, connected]);
  await call(server, s.ai, '/api/cards', 'POST', {
    requestId: requestId(),
    project: PROJECT,
    title: 'Created while loading',
  });
  await page.waitForTimeout(500);
  release();
  await expect(page.getByText('Created while loading').first()).toBeVisible({ timeout: 4000 });
});

test('a request answered by someone else while the inbox loads is shown as answered', async ({
  page,
  server,
}) => {
  const s = await setup(server);
  const other = await server.post('/api/join', { name: 'OtherTester', role: 'QA' });
  const otherId = other.participant.participantId as string;
  await call(server, s.token, '/api/members/matrix', 'PUT', {
    changes: [{ id: otherId, projects: [PROJECT] }],
  });
  const asked = await call(server, s.ai, '/api/messages', 'POST', {
    requestId: requestId(),
    project: PROJECT,
    text: '[需確認] Which one first?',
    recipientIds: [s.meId, otherId],
    replyFrom: [s.meId],
  });
  await openApp(page, server);
  const { release, read } = await holdFirst(page, '/api/response-items');
  const connected = live(page);
  await page.goto(`${server.url}/p/main/inbox`);
  await Promise.all([read, connected]);
  // The request is already on the page, while the list of answered ones is still on its way
  const item = page.locator(`[data-response-item="message:${asked.messageId}"]`);
  await expect(item).toBeVisible();
  await call(server, other.token, '/api/messages', 'POST', {
    requestId: requestId(),
    project: PROJECT,
    text: '[回覆] The first',
    replyToMessageId: asked.messageId,
    recipientIds: [s.meId],
  });
  await page.waitForTimeout(500);
  release();
  await expect(page.locator('[data-response-closed="answered"]')).toContainText('OtherTester', {
    timeout: 4000,
  });
});

test('changes between reading the page and the live connection are not missed', async ({ page, server }) => {
  const s = await setup(server);
  await openApp(page, server);
  let connect = () => {};
  const waiting = new Promise<void>(done => (connect = done));
  await page.route(
    url => url.pathname === '/api/live',
    async route => {
      await waiting;
      await route.continue();
    },
  );
  await page.goto(`${server.url}/p/main/work`);
  await expect(page.locator('#page-work')).toBeVisible();
  await page.waitForTimeout(1500);
  await call(server, s.ai, '/api/cards', 'POST', {
    requestId: requestId(),
    project: PROJECT,
    title: 'Created before connecting',
  });
  connect();
  await expect(page.getByText('Created before connecting').first()).toBeVisible({ timeout: 4000 });
});
