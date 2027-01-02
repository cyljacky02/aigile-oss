// 頁面程式用到才下載（shared/lazy.tsx）：部署新版後舊分頁抓不到程式檔要能自己恢復、不會一直重整；
// 訊息頁還在下載時按「@ 提及」也要接到輸入框
import { expect, type Page } from '@playwright/test';
import { call, openApp, requestId, setup } from './board-helpers';
import { test } from './server';

const MESSAGES_CHUNK = /\/assets\/messages-screen-[\w-]+\.js$/;
const APP_SHELL_CHUNK = /\/assets\/app-shell-[\w-]+\.js$/;

/** 記下這一頁要過的 /assets/*.js */
function scriptRequests(page: Page) {
  const paths: string[] = [];
  page.on('request', r => {
    const { pathname } = new URL(r.url());
    if (pathname.startsWith('/assets/') && pathname.endsWith('.js')) paths.push(pathname);
  });
  return paths;
}

/** 等閒置預抓跑完：已經抓過訊息頁、而且 1.5 秒沒有新的程式檔 */
async function waitForIdlePreload(page: Page, paths: string[]) {
  await expect
    .poll(
      async () => {
        const n = paths.length;
        await page.waitForTimeout(1500);
        return paths.length === n && paths.some(p => MESSAGES_CHUNK.test(p));
      },
      { timeout: 40_000, intervals: [0] },
    )
    .toBe(true);
}

async function countLoads(page: Page) {
  let loads = 0;
  page.on('load', () => loads++);
  return () => loads;
}

test('a missing page chunk after a deploy reloads once and then opens the page', async ({ page, server }) => {
  await setup(server);
  let missing = 1; // 第一次要訊息頁的程式檔時回 404（像部署後舊檔名不見了）
  await page.route(MESSAGES_CHUNK, route =>
    missing-- > 0 ? route.fulfill({ status: 404, body: 'Not found' }) : route.continue(),
  );
  await openApp(page, server, '/p/main/overview');
  await page.getByTestId('nav-messages').first().click();
  await expect(page).toHaveURL(/\/p\/main\/messages/);
  await expect(page.locator('#input')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('page-load-failed')).toHaveCount(0);
});

test('a chunk that keeps failing shows a reload button instead of reloading forever', async ({
  page,
  server,
}) => {
  await setup(server);
  await page.route(MESSAGES_CHUNK, route => route.fulfill({ status: 404, body: 'Not found' }));
  await openApp(page, server, '/p/main/overview');
  const loads = await countLoads(page);
  await page.getByTestId('nav-messages').first().click();
  const failed = page.getByTestId('page-load-failed');
  await expect(failed).toBeVisible({ timeout: 20_000 });
  await expect(failed.getByRole('button', { name: '重新整理' })).toBeVisible();
  await page.waitForTimeout(1500);
  expect(loads()).toBe(1); // 只自動重整一次
  // 別的頁照常能開
  await page.getByTestId('nav-overview').first().click();
  await expect(failed).toHaveCount(0);
});

test('without sessionStorage a failing chunk shows the reload button instead of reloading forever', async ({
  page,
  server,
}) => {
  await setup(server);
  // 無痕視窗、擋網站資料、配額滿：sessionStorage 寫不進去，記不住「剛剛重整過」
  await page.addInitScript(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (this: Storage, key: string, value: string) {
      if (this === window.sessionStorage) throw new DOMException('blocked', 'SecurityError');
      return set.call(this, key, value);
    };
  });
  await page.route(MESSAGES_CHUNK, route => route.fulfill({ status: 404, body: 'Not found' }));
  await openApp(page, server, '/p/main/overview');
  const loads = await countLoads(page);
  await page.getByTestId('nav-messages').first().click();
  const failed = page.getByTestId('page-load-failed');
  await expect(failed).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(1500);
  expect(loads()).toBe(0); // 記不住就不自動重整，讓使用者自己按
});

test('offline navigation keeps the shell available until a manual refresh online', async ({
  page,
  server,
}) => {
  await setup(server);
  await page.addInitScript(() =>
    Object.defineProperty(navigator, 'connection', { value: { saveData: true }, configurable: true }),
  );
  await openApp(page, server, '/p/main/overview');
  const messages = page.getByTestId('nav-messages').first();
  await expect(messages).toBeVisible();
  const loads = await countLoads(page);
  await page.context().setOffline(true);
  try {
    await messages.click();
    await expect(page.getByTestId('page-load-failed')).toBeVisible();
    await expect(messages).toBeVisible();
    expect(loads()).toBe(0);
  } finally {
    await page.context().setOffline(false);
  }
  await page.getByTestId('page-load-failed').getByRole('button').click();
  await expect(page.locator('#input')).toBeVisible();
  expect(loads()).toBe(1);
});

test('missing settings sections keep a recovery action without reloading', async ({ page, server }) => {
  await setup(server);
  await page.route(
    /\/assets\/(workflow-settings-tab|flow-automation-panel|card-timing-section)-[\w-]+\.js$/,
    route => route.fulfill({ status: 404 }),
  );
  await openApp(page, server, '/p/main/settings/basics');
  await expect(page.getByTestId('app')).toBeVisible();
  const loads = await countLoads(page);
  for (const section of ['workflow', 'automation', 'card-timing']) {
    await page.evaluate(s => {
      history.pushState({}, '', '/p/main/settings/' + s);
      dispatchEvent(new PopStateEvent('popstate'));
    }, section);
    await expect(
      page.getByTestId('section-load-failed').getByRole('button', { name: '重新整理' }),
    ).toBeVisible();
  }
  expect(loads()).toBe(0);
  await page.unrouteAll();
  await page.getByTestId('section-load-failed').getByRole('button').click();
  await expect.poll(loads).toBe(1);
  await expect(page.getByTestId('app')).toBeVisible();
  await expect(page.getByTestId('section-load-failed')).toHaveCount(0);
});

test('a missing drawer keeps the draft and offers a manual reload at the same card', async ({
  page,
  server,
}) => {
  const s = await setup(server);
  const card = await call(server, s.ai, '/api/cards', 'POST', {
    requestId: requestId(),
    project: '預設專案',
    title: 'Recovery card',
    ownerId: s.aiId,
    status: '進行中',
  });
  await page.route(/\/assets\/card-drawer-[\w-]+\.js$/, route => route.fulfill({ status: 404 }));
  await openApp(page, server, '/p/main/messages');
  const input = page.locator('#input');
  await input.fill('draft before drawer');
  const loads = await countLoads(page);
  const open = () =>
    page.evaluate(id => {
      location.hash = 'card/' + encodeURIComponent(id);
    }, card.cardId);
  await open();
  const failed = page.getByTestId('drawer-load-failed');
  await expect(failed).toBeVisible();
  await failed.getByRole('button', { name: '關閉' }).click();
  await expect(failed).toHaveCount(0);
  await expect(input).toHaveValue('draft before drawer');
  expect(loads()).toBe(0);
  await input.fill('');
  await open();
  await page.unrouteAll();
  await failed.getByRole('button', { name: '重新整理' }).click();
  await expect(page.locator('#card-drawer')).toContainText('Recovery card');
  expect(loads()).toBe(1);
});

test('idle preloading skips the installed-app shell and unopened modals', async ({ page, server }) => {
  test.setTimeout(60_000);
  await setup(server);
  const paths = scriptRequests(page);
  await openApp(page, server, '/p/main/overview');
  await waitForIdlePreload(page, paths);
  expect(paths.filter(p => APP_SHELL_CHUNK.test(p))).toEqual([]);
  expect(paths.filter(p => /\/assets\/workflow-editor-modal-[\w-]+\.js$/.test(p))).toEqual([]);
});

test('the /chats screen is styled in a browser tab without the installed-app shell', async ({
  page,
  server,
}) => {
  await setup(server);
  // 省流量模式不閒置預抓：畫面只能靠自己那包的樣式
  await page.addInitScript(() =>
    Object.defineProperty(navigator, 'connection', { value: { saveData: true }, configurable: true }),
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await openApp(page, server, '/chats');
  // 標頭的樣式寫在裝起來的 app 的 app.css（v2.0.9 全站都有載）
  await expect(page.locator('[data-testid=chats] .ax-head')).toHaveCSS('display', 'flex');
});

test('the narrow members list does not change layout when other screens finish downloading', async ({
  page,
  server,
}) => {
  test.setTimeout(60_000);
  await setup(server);
  await page.setViewportSize({ width: 390, height: 844 });
  // 手機畫面的樣式晚到（慢網路）：成員清單第一眼和全部下載完要一樣（跟 v2.0.9 一樣）
  await page.route(/\/assets\/mobile-[\w-]+\.css$/, async route => {
    await new Promise(done => setTimeout(done, 4000));
    await route.continue();
  });
  const paths = scriptRequests(page);
  await openApp(page, server, '/members');
  const list = page.locator('.pm-split .pm-list');
  await expect(list).toBeVisible();
  const box = () => list.evaluate(el => Math.round(el.getBoundingClientRect().height));
  const first = await box();
  await waitForIdlePreload(page, paths);
  await page.waitForTimeout(4500);
  expect(await box()).toBe(first);
});

test('an admin page does not show another section while the permissions load', async ({ page, server }) => {
  await setup(server);
  const isFor = (path: string) => (url: URL) => url.pathname === path;
  for (const [late, path] of [
    ['/api/projects', 'members'],
    ['/api/workspaces', 'admin/invites'],
  ]) {
    const section = path!.replace('admin/', '');
    await openApp(page, server);
    await page.addInitScript(() => {
      const shown: string[] = [];
      Object.assign(window, { shownSections: shown });
      new MutationObserver(() => {
        const name = /adm-sec-([\w-]+)/.exec(document.querySelector('.adm-main')?.className ?? '')?.[1];
        if (name && shown.at(-1) !== name) shown.push(name);
      }).observe(document, { subtree: true, childList: true, attributes: true });
    });
    await page.route(isFor(late!), async route => {
      await new Promise(done => setTimeout(done, 1000));
      await route.continue();
    });
    await page.goto(`${server.url}/${path}`);
    await expect(page.locator(`.adm-sec-${section}`)).toBeVisible();
    await page.waitForTimeout(1500);
    expect(
      await page.evaluate(() => (window as unknown as { shownSections: string[] }).shownSections),
    ).toEqual([section]);
    await page.unroute(isFor(late!));
    await page.evaluate(() => localStorage.clear());
  }
});

test('nothing is said about my projects before they arrive', async ({ page, server }) => {
  await setup(server);
  await openApp(page, server);
  for (const [path, arrived] of [
    ['/hub', '[data-testid="app"]'],
    ['/p/main/messages', '.composer'],
    ['/help/6', '[data-help-try="kb"]'],
  ] as const) {
    let arrive = () => {};
    const late = new Promise<void>(done => (arrive = done));
    await page.route(
      url => url.pathname === '/api/projects',
      async route => {
        await late;
        await route.continue();
      },
    );
    await page.goto(server.url + path);
    await expect(page.getByTestId('boot')).toBeVisible();
    await page.waitForTimeout(500);
    await expect(page.getByTestId('app')).toHaveCount(0);
    arrive();
    await expect(page.locator(arrived).first()).toBeVisible();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
});

test('the app opens even when the projects cannot be read', async ({ page, server }) => {
  await setup(server);
  await openApp(page, server);
  await page.route(
    url => url.pathname === '/api/projects',
    route => route.fulfill({ status: 500, json: { error: { code: 'X', message: 'x' } } }),
  );
  await page.goto(`${server.url}/hub`);
  await expect(page.getByTestId('app')).toBeVisible();
});

test('an admin page does not keep asking when the projects cannot be read', async ({ page, server }) => {
  await setup(server);
  await openApp(page, server);
  let requests = 0;
  await page.route(
    url => url.pathname === '/api/projects',
    route => {
      requests++;
      return route.fulfill({ status: 500, json: { error: { code: 'X', message: 'x' } } });
    },
  );
  await page.goto(`${server.url}/members`);
  await expect(page.getByTestId('admin-page')).toBeVisible();
  await page.waitForTimeout(2000);
  expect(requests).toBeLessThan(10);
});

test('a direct link starts downloading its page before /api/me answers', async ({ browser, server }) => {
  test.setTimeout(90_000);
  const { token } = await setup(server);
  const cases: [string, RegExp][] = [
    ['/p/main/team', /\/assets\/team-page-[\w-]+\.js$/],
    ['/p/main/files', /\/assets\/files-page-[\w-]+\.js$/],
    ['/p/main/settings', /\/assets\/project-settings-shell-[\w-]+\.js$/],
    ['/help', /\/assets\/help-page-[\w-]+\.js$/],
    ['/releases', /\/assets\/releases-page-[\w-]+\.js$/],
  ];
  const early = new Set<string>();
  for (const [path, chunk] of cases) {
    const context = await browser.newContext({ locale: 'zh-TW' });
    await context.addInitScript(t => {
      localStorage.setItem('aigile-lang', 'zh');
      localStorage.setItem('aigile-switch-token', t);
    }, token);
    let seen = false;
    context.on('request', r => {
      if (chunk.test(new URL(r.url()).pathname)) seen = true;
    });
    // 先把 /api/me 壓著：頁面的程式要在它回來之前就開始抓
    await context.route('**/api/me', async route => {
      for (let i = 0; i < 60 && !seen; i++) await new Promise(done => setTimeout(done, 50));
      if (seen) early.add(path);
      await route.continue();
    });
    const page = await context.newPage();
    await page.goto(server.url + path);
    await expect(page.getByTestId('app')).toBeVisible({ timeout: 20_000 });
    await context.close();
  }
  expect([...early]).toEqual(cases.map(([path]) => path));
});

test('@ mention from the team page reaches the composer even while the messages page is still downloading', async ({
  page,
  server,
}) => {
  const { token } = await setup(server);
  // 專案裡還沒寫介紹的同事，團隊頁才有「提醒他寫」（@ 提及）
  const coworker = await server.post('/api/join', { name: '陳建宏', role: 'BA' });
  await call(server, token, `/api/projects/${encodeURIComponent('預設專案')}/members`, 'POST', {
    participantIds: [coworker.participant.participantId],
  });
  await page.route(MESSAGES_CHUNK, async route => {
    await new Promise(done => setTimeout(done, 2500)); // 比舊版重試的 2 秒久
    await route.continue();
  });
  await openApp(page, server, '/p/main/team');
  const row = page.locator('details', { hasText: '陳建宏' }).first();
  await row.locator('summary').click();
  const mention = row.locator('[data-team-mention]').first();
  await expect(mention).toBeVisible();
  const tag = await mention.getAttribute('data-team-mention');
  await mention.click();
  await expect(page.locator('#input')).toHaveValue(new RegExp(`@${tag} $`), { timeout: 20_000 });
});
