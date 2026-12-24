// 工作頁看板（舊版 public/ 與新版 dist/ 共跑）
// 轉自 card-columns-ui-test、cards-pagination-ui-test、board-scroll-ui-test、board-wrap-ui-test
import { expect, type Page } from '@playwright/test';
import { call, openApp, requestId, setup, sql } from './board-helpers';
import { test, type Server } from './server';

const PROJECT = '預設專案';
const WORK = '/p/main/work';
type Setup = Awaited<ReturnType<typeof setup>>;

async function showBoard(page: Page, server: Server, lang = 'zh') {
  await openApp(page, server, WORK, lang);
  await page.locator('[data-view="B"]:visible').click();
  await expect(page.locator('.board')).toBeVisible();
}

const column = (page: Page, status: string) => page.locator(`.bcol[data-col="${status}"]`);
const tiles = (page: Page, status: string) => column(page, status).locator('[data-card]');
const idsIn = async (page: Page, status: string) =>
  (await tiles(page, status).evaluateAll(list => list.map(e => (e as HTMLElement).dataset.card!))).sort();

/** 大量卡片：直接寫庫，編號接在 from 之後 */
function seedCards(
  server: Server,
  s: Setup,
  tag: string,
  [from, to]: [number, number],
  status: string,
  options: { owner?: string | null; at?: string; title?: string; next?: string; verified?: boolean } = {},
) {
  const at = options.at ?? new Date(Date.now() - 86_400_000).toISOString();
  const done = status === '已完成';
  sql(
    server,
    `WITH RECURSIVE cnt(n) AS (SELECT ${from} UNION ALL SELECT n + 1 FROM cnt WHERE n < ${to})
     INSERT INTO cards (uid, type, title, owner_id, status, created_by, project, proj_no, version, created_at, updated_at, next, done_by, done_at, verified_by, verified_at)
     SELECT '${tag}_' || n, '工作', ? || ' ' || n, ?, ?, ?, '${PROJECT}', n, 1, ?, ?, ?, ?, ?, ?, ? FROM cnt`,
    options.title ?? '大量卡片',
    options.owner ?? null,
    status,
    s.meId,
    at,
    at,
    options.next ?? '',
    done ? s.meId : null,
    done ? at : null,
    done && options.verified !== false ? s.meId : null,
    done && options.verified !== false ? at : null,
  );
}

const createCard = (server: Server, s: Setup, title: string, body: Record<string, unknown> = {}) =>
  call(server, s.token, '/api/cards', 'POST', {
    requestId: requestId(),
    project: PROJECT,
    title,
    ownerId: s.aiId,
    ...body,
  });

test('五欄、每張卡落在哪一欄與「等誰」那一行；打開卡片；記得上次的檢視；英文', async ({ page, server }) => {
  const s = await setup(server);
  const ids: Record<string, string> = {};
  const card = async (title: string, set: Record<string, string | null> = {}, body = {}) => {
    ids[title] = (await createCard(server, s, title, body)).cardId;
    for (const [field, value] of Object.entries(set))
      sql(server, `UPDATE cards SET ${field} = ? WHERE title = ?`, value, title);
  };
  const at = new Date().toISOString();
  const done = { status: '已完成', done_by: s.aiId, done_at: at };
  await card('待整理的', { status: '待整理' });
  await card('沒人接', { status: '待處理', owner_id: null });
  await card('等我回', { status: '進行中', wait_for_id: s.meId });
  await card('等前置', { status: '進行中' });
  await card('金流帳號', { status: '受阻', blocker: '等廠商給帳號' }, { type: '阻塞' });
  await card('退款流程', { status: '待確認', wait_for_id: s.meId });
  await card(
    '先做哪種',
    { status: '待確認', wait_for_id: s.meId },
    { type: '決策', question: '先做哪種？', options: ['刷卡', '轉帳'], deciderId: s.meId },
  );
  await card('做完沒驗', done);
  await card('驗收過', { ...done, verified_by: s.meId, verified_at: at });
  await card('會議紀錄', { status: '進行中' }, { type: '人類紀錄', ownerId: undefined });
  await call(server, s.token, `/api/cards/${ids['等前置']}/links`, 'POST', {
    kind: 'blockedBy',
    cardId: ids['待整理的'],
  });

  await showBoard(page, server);
  await expect(page.locator('.bcol')).toHaveCount(5);
  await expect(page.locator('.bcol-head b')).toHaveText(['待處理', '進行中', '卡住', '等確認', '已完成']);
  await expect(page.locator('.bcol-head .wcount')).toHaveText(['3', '2', '1', '3', '1']);
  const { counts } = await call(server, s.token, '/api/cards?limit=1&counts=1');
  expect(counts.byColumn[PROJECT]).toMatchObject({
    待處理: 2,
    進行中: 2,
    受阻: 1,
    待確認: 3,
    已完成: 1,
  });
  expect(counts.byStatus[PROJECT]).toMatchObject({ 待整理: 1, 進行中: 3 });
  const want = (...titles: string[]) => titles.map(t => ids[t]).sort();
  expect(await idsIn(page, '待處理')).toEqual(want('待整理的', '沒人接', '會議紀錄'));
  expect(await idsIn(page, '待確認')).toEqual(want('退款流程', '先做哪種', '做完沒驗'));
  expect(await idsIn(page, '已完成')).toEqual(want('驗收過'));
  const note = page.locator(`.board [data-card="${ids['會議紀錄']}"]`);
  await expect(note.locator('.pill-tag.grey')).toHaveText('備忘');
  await expect(note).toHaveAttribute('draggable', 'true');

  const tile = (title: string) => page.locator(`.ctile[data-card="${ids[title]}"]`);
  for (const [title, who] of [
    ['沒人接', '還沒有人接'],
    ['等我回', '等你回覆'],
    ['等前置', `等 ${ids['待整理的']} 做完`],
    ['金流帳號', '卡住：等廠商給帳號'],
    ['退款流程', '等你驗收'],
    ['先做哪種', '等你決定'],
    ['做完沒驗', '等人驗收'],
  ])
    await expect(tile(title).locator('.cwho > span:last-child')).toHaveText(who);
  await expect(tile('等我回').locator('.cwho')).toHaveClass(/\bme\b/);
  await expect(tile('金流帳號').locator('.cwho')).toHaveClass(/\bbad\b/);
  await expect(page.locator('.board .ctype')).toHaveText(['決策']);
  await expect(page.locator('.work-title [data-work-open-cnt]')).toHaveText('8 張未完成');

  await tile('等我回').locator('button.ctile-title').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#card-drawer')).toContainText('等我回');

  // 重新整理後還是看板
  await page.goto(server.url + WORK);
  await expect(page.locator('.board')).toBeVisible();

  await page.locator('[data-view="A"]:visible').click();
  await expect(page.locator('.board')).toHaveCount(0);
});

test('英文看板與空欄、已封存欄', async ({ page, server }) => {
  const s = await setup(server);
  const old = await createCard(server, s, '很久以前做完的');
  sql(
    server,
    "UPDATE cards SET status = '已封存', updated_at = ? WHERE title = ?",
    '2026-11-01T00:00:00.000Z',
    '很久以前做完的',
  );

  await showBoard(page, server, 'en');
  await expect(page.locator('.bcol-head b')).toHaveText([
    'To do',
    'In progress',
    'Blocked',
    'In review',
    'Done',
  ]);
  await expect(column(page, '待處理').locator('.bempty')).toHaveText('Drag cards here');
  await expect(column(page, '已完成').locator('.bempty')).toHaveText(
    'Cards land here once they are verified',
  );
  await expect(column(page, '已完成').locator('[data-show-archived]')).toContainText('1');
  await expect(page.locator('[data-card]')).toHaveCount(0);

  await page.locator('#toggle-archived').click();
  await expect(tiles(page, '已封存')).toHaveCount(1);
  await expect(column(page, '已封存').locator(`[data-card="${old.cardId}"]`)).toBeVisible();
  await page.locator('#toggle-archived').click();
  await expect(column(page, '已封存')).toHaveCount(0);
  await column(page, '已完成').locator('[data-show-archived]').click();
  await expect(tiles(page, '已封存')).toHaveCount(1);
});

test.describe('看板上限 20', () => {
  test.use({ env: { AIGILE_BOARD_LIMIT: '20' } });

  test('超過上限的提示、標題總數、已完成欄的說明（中英）', async ({ page, server }) => {
    const s = await setup(server);
    seedCards(server, s, 'cap_old', [1, 1], '待處理', { at: '2026-11-01T00:00:00.000Z', title: '被擠出的' });
    seedCards(server, s, 'cap_open', [2, 25], '待處理', { at: '2026-11-15T00:00:00.000Z' });
    seedCards(server, s, 'cap_done', [26, 30], '已完成');

    await showBoard(page, server);
    await expect(page.locator('.board-cap')).toHaveText(
      '⚠ 卡片太多，看板只放 20 張。還有 5 張未結案的卡沒顯示，可以用搜尋或篩選找。',
    );
    await expect(page.locator('.work-title [data-work-open-cnt]')).toHaveText('顯示 20／共 25 張未完成');
    await expect(column(page, '已完成').locator('.bempty')).toHaveText('因為上限沒有載入已完成的卡');
    await expect(column(page, '已完成').locator('.wcount')).toHaveText('5');
    await expect(tiles(page, '待處理')).toHaveCount(20);
    await expect(tiles(page, '已完成')).toHaveCount(0);
    await expect(page.locator('.board')).not.toContainText('被擠出的');

    await page.addInitScript(() => localStorage.setItem('aigile-lang', 'en'));
    await page.reload();
    await expect(page.locator('.board-cap')).toHaveText(
      "⚠ Too many cards; the board shows 20. 5 more open cards aren't shown. Use search or filters to find them.",
    );
    await expect(page.locator('.work-title [data-work-open-cnt]')).toHaveText('Showing 20 of 25 open cards');
    await expect(column(page, '已完成').locator('.bempty')).toHaveText('Done cards not loaded (board limit)');
  });
});

test('上限 200 時左邊欄位優先：舊的待處理全數出現、已完成只載入剩下的名額', async ({ page, server }) => {
  const s = await setup(server);
  seedCards(server, s, 'pri_todo', [1, 20], '待處理', { at: '2026-11-10T00:00:00.000Z', owner: s.meId });
  seedCards(server, s, 'pri_done', [21, 250], '已完成');

  await showBoard(page, server);
  await expect(tiles(page, '待處理')).toHaveCount(20);
  await expect(tiles(page, '已完成')).toHaveCount(180);
  await expect(page.locator('.board-cap')).toHaveCount(0);
  await expect(column(page, '已完成').locator('.bempty')).toHaveText('還有 50 張沒載入');
});

test('超過 200 張變動時增量同步不漏接', async ({ page, server }) => {
  const s = await setup(server);
  const trigger = await createCard(server, s, '觸發同步卡', { ownerId: s.meId, status: '待處理' });
  sql(server, 'UPDATE cards SET updated_at = ? WHERE title = ?', '2026-11-10T00:00:00.000Z', '觸發同步卡');
  await showBoard(page, server);
  await expect(tiles(page, '待處理')).toHaveCount(1);

  // 直接寫庫不發即時通知，接著改一張卡讓畫面增量同步
  seedCards(server, s, 'since', [3, 207], '進行中', { at: new Date().toISOString() });
  await call(server, s.token, `/api/cards/${trigger.cardId}`, 'PATCH', {
    title: 'server-bump',
    version: trigger.version,
  });
  await expect(tiles(page, '進行中')).toHaveCount(205, { timeout: 15_000 });
  await expect(column(page, '待處理')).toContainText('server-bump');
});

test('寬版：欄內自己捲、整頁不多捲軸、更新後位置不跳、放不下時「還有 N 欄」', async ({ page, server }) => {
  const s = await setup(server);
  const first = await createCard(server, s, '最舊的一張', { status: '進行中' });
  sql(server, 'UPDATE cards SET updated_at = ? WHERE title = ?', '2026-11-01T00:00:00.000Z', '最舊的一張');
  seedCards(server, s, 'scroll', [2, 60], '進行中', {
    owner: s.aiId,
    title: '看板排版測試：標題長一點會換行',
    next: '版本 0208a1dc19e962b8dd73364d287c44897ea4455d0208a1dc19e962b8dd73364d287c448 交給測試',
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  await showBoard(page, server);
  const busy = column(page, '進行中');
  await expect(tiles(page, '進行中')).toHaveCount(60);
  const layout = () =>
    page.evaluate(() => {
      const col = document.querySelector('.bcol[data-col="進行中"]')!;
      const work = document.querySelector('#page-work')!;
      return {
        inView: col.getBoundingClientRect().bottom <= innerHeight,
        scrolls: col.scrollHeight > col.clientHeight + 50,
        page: work.scrollHeight - work.clientHeight <= 1,
        wide: [...document.querySelectorAll('.bcol')].filter(x => x.scrollWidth > x.clientWidth + 1).length,
      };
    });
  await expect.poll(layout).toEqual({ inView: true, scrolls: true, page: true, wide: 0 });

  sql(server, 'UPDATE cards SET board_order = -1 WHERE title = ?', '最舊的一張'); // 排在欄尾
  await page.reload();
  await expect(tiles(page, '進行中')).toHaveCount(60);
  await busy.locator('[data-card]').first().hover();
  for (let i = 0; i < 12; i++) await page.mouse.wheel(0, 2000);
  await expect(busy.locator(`[data-card="${first.cardId}"]`)).toBeInViewport();

  await busy.evaluate(e => (e.scrollTop = 900));
  await call(server, s.token, `/api/cards/${first.cardId}`, 'PATCH', {
    title: '有新動靜',
    version: first.version,
  });
  await expect(busy.locator(`[data-card="${first.cardId}"]`)).toContainText('有新動靜');
  await expect(busy.locator('[data-card]').last()).toHaveAttribute('data-card', first.cardId); // 有動靜不跳位
  expect(await busy.evaluate(e => e.scrollTop)).toBeGreaterThan(500);
  const dragAtEdge = (edge: 'top' | 'bottom') =>
    busy.evaluate((col, side) => {
      const item = col.querySelector('.ctile')!;
      const rect = col.getBoundingClientRect();
      const dataTransfer = new DataTransfer();
      const start = col.scrollTop;
      item.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer }));
      item.dispatchEvent(
        new DragEvent('dragover', {
          bubbles: true,
          cancelable: true,
          dataTransfer,
          clientX: rect.left + rect.width / 2,
          clientY: side === 'top' ? rect.top + 10 : rect.bottom - 10,
        }),
      );
      item.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer }));
      return col.scrollTop - start;
    }, edge);
  expect(await dragAtEdge('bottom')).toBeGreaterThan(0);
  expect(await dragAtEdge('top')).toBeLessThan(0);

  // 窄一點放不下五欄：按鈕告訴你右邊還有幾欄
  await page.setViewportSize({ width: 940, height: 800 });
  const right = page.locator('.board-more:not(.left)');
  await expect(right).toHaveText(/還有 \d+ 欄 →/);
  await expect(page.locator('.board-more.left')).toBeHidden();
  await right.click();
  await expect(right).toBeHidden();
  await expect(page.locator('.board-more.left')).toBeVisible();
});

test('窄版一次一欄，不左右捲', async ({ page, server }) => {
  const s = await setup(server);
  await createCard(server, s, '進行中的卡', { status: '進行中' });
  await createCard(server, s, '待處理的卡', { status: '待處理' });
  await page.setViewportSize({ width: 375, height: 800 });
  await openApp(page, server, WORK);
  await page.locator('[data-view="B"]:visible').click();
  await expect(page.locator('.bcol')).toHaveCount(1);
  await expect(page.locator('.bcol')).toContainText('進行中的卡');
  await page.locator('[data-mcol="待處理"]').click();
  await expect(page.locator('.bcol')).toContainText('待處理的卡');
  await expect(page.locator('[data-mcol="待處理"]')).toHaveAttribute('aria-pressed', 'true');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
});

for (const lang of ['zh', 'en'])
  test(`長字不撐破欄寬（${lang}）`, async ({ page, server }) => {
    const s = await setup(server);
    const long = 'https://example.invalid/very/long/path/without/any/break/opportunity/at/all/index.html';
    await createCard(server, s, long, { status: '進行中' });
    await createCard(server, s, 'ABCDEFGHIJKLMNOPQRSTUVWXYZABCDEFGHIJKLMNOPQRSTUVWXYZ', { status: '待處理' });
    await page.setViewportSize({ width: 1280, height: 800 });
    await showBoard(page, server, lang);
    await expect(page.locator('[data-card]')).toHaveCount(2);
    const clipped = await page.evaluate(() =>
      [...document.querySelectorAll('.bcol')].flatMap(col => {
        const edge = col.getBoundingClientRect().left + col.clientLeft + col.clientWidth;
        const over = [...col.querySelectorAll<HTMLElement>('.ctile, .ctile *')].filter(
          e => e.offsetParent && e.getBoundingClientRect().right > edge + 0.5,
        );
        return col.scrollWidth > col.clientWidth + 1 || over.length ? [col.getAttribute('data-col')] : [];
      }),
    );
    expect(clipped).toEqual([]);
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize({ width: 375, height: 800 });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
      .toBeLessThanOrEqual(376);
  });
