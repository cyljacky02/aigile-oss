// 看板篩選（舊版 public/ 與新版 dist/ 共跑），轉自 board-filter-ui-test
// 同欄是或、不同欄是且；勾了馬上套用、清單不收；每個專案各記各的；沒選的狀態欄收成窄條
import { expect, type Page } from '@playwright/test';
import { call, openApp, requestId, setup, sql } from './board-helpers';
import { test, type Server } from './server';

const PROJECT = '預設專案';

async function seed(server: Server) {
  const s = await setup(server, [PROJECT]);
  const b = await call(server, s.token, '/api/my-ais', 'POST', {
    projects: [PROJECT],
    roleKey: 'PG',
    role: '程式開發',
    name: '小測',
    duties: 'x',
    style: 'x',
    autonomy: 'x',
    mustConfirm: 'x',
    handoff: 'x',
  });
  const card = async (title: string, status: string, owner: string | null, type = '工作', old = 0) => {
    await call(server, s.token, '/api/cards', 'POST', { project: PROJECT, title, requestId: requestId() });
    sql(
      server,
      'UPDATE cards SET status = ?, owner_id = ?, type = ? WHERE title = ?',
      status,
      owner,
      type,
      title,
    );
    if (!old) return;
    const at = new Date(Date.now() - old * 86_400_000).toISOString();
    sql(server, 'UPDATE cards SET updated_at = ?, created_at = ? WHERE title = ?', at, at, title);
    sql(server, 'DELETE FROM card_log WHERE card_seq = (SELECT seq FROM cards WHERE title = ?)', title);
  };
  await card('甲：小程進行', '進行中', s.aiId);
  await card('乙：小測進行', '進行中', b.participantId);
  await card('丙：小程受阻', '受阻', s.aiId, '阻塞');
  await card('丁：我待處理', '待處理', s.meId);
  await card('戊：沒人', '待處理', null);
  await card('己：很久沒動', '進行中', s.aiId, '工作', 9);
  return { ...s, bId: b.participantId as string };
}

/** 畫面上看得到哪幾張（每張標題第一個字） */
const shown = (page: Page) => async () =>
  (await page.locator('.ctile-title, .crow-title').allTextContents())
    .map(t => /[甲乙丙丁戊己](?=：)/.exec(t)?.[0] ?? '')
    .sort()
    .join('');
const letters = (text: string) => text.split('').sort().join('');
const showsCards = (page: Page, text: string) => expect.poll(shown(page)).toBe(letters(text));

const button = (page: Page, column: string) => page.locator(`[data-wf-open="${column}"] span`).first();
const option = (page: Page, column: string, value: string) =>
  page.locator(`#work-flt-drawer [data-wf="${column}"][value="${value}"]`);
const count = (page: Page, column: string, value: string) =>
  page.locator(`label.wf-opt:has([data-wf="${column}"][value="${value}"]) .wf-n`);
const pop = (page: Page, column: string) => page.locator(`.wf-pop[data-wf-pop="${column}"]`);
async function openPop(page: Page, column: string) {
  if (!(await pop(page, column).isVisible())) await page.locator(`[data-wf-open="${column}"]`).click();
}
async function tick(page: Page, column: string, value: string) {
  await openPop(page, column);
  await option(page, column, value).click();
}

test('複選、窄條、已套用標籤、記住、時間', async ({ page, server }) => {
  const s = await seed(server);
  await openApp(page, server, '/p/main/work');
  await page.locator('[data-view="B"]:visible').click();
  await expect(page.locator('.ctile')).toHaveCount(6);
  const filterButton = page.locator('#tb-page [data-tb-filter]');
  const drawer = page.locator('#work-flt-drawer');
  await expect(filterButton).toHaveText('篩選 ▾');
  await filterButton.click();
  await expect(drawer).toBeVisible();
  for (const [column, text] of [
    ['owner', '負責人'],
    ['status', '狀態'],
    ['type', '類型'],
    ['time', '時間'],
  ])
    await expect(button(page, column)).toHaveText(text);
  expect((await drawer.boundingBox())!.height).toBeLessThanOrEqual(60);

  await openPop(page, 'owner');
  await expect(count(page, 'owner', s.aiId)).toHaveText('3');
  await expect(count(page, 'owner', 'none')).toHaveText('1');
  await expect(count(page, 'owner', s.meId)).toHaveText('1');
  await expect(page.locator('.wf-grp > b')).toHaveText(['人', 'AI']);
  await expect(page.locator(`label.wf-opt:has([value="${s.aiId}"])`)).toContainText('PG');

  // 同欄是「或」，勾了清單不收
  await option(page, 'owner', s.aiId).click();
  await expect(button(page, 'owner')).toHaveText('負責人：程式助手');
  await option(page, 'owner', s.bId).click();
  await expect(button(page, 'owner')).toHaveText('負責人 · 2');
  await expect(pop(page, 'owner')).toBeVisible();
  await showsCards(page, '丙乙己甲');

  // 不同欄是「且」，張數跟著算
  await tick(page, 'status', '進行中');
  await expect(pop(page, 'owner')).toBeHidden();
  await showsCards(page, '乙己甲');
  await expect(count(page, 'status', '受阻')).toHaveText('1');
  await expect(count(page, 'owner', s.aiId)).toHaveText('2');
  await expect(filterButton).toContainText('篩選 · 3');
  await expect(page.locator('.bcol-strip')).toHaveCount(4);
  expect((await page.locator('.bcol-strip').first().boundingBox())!.width).toBeCloseTo(52, 0);

  // 找成員
  await openPop(page, 'owner');
  await page.locator('[data-wf-find]').fill('小測');
  await expect(page.locator('.wf-pop[data-wf-pop="owner"] .wf-opt:visible .wf-tx')).toHaveText([/^小測/]);
  await page.locator('[data-wf-find]').fill('');

  // 按外面只收下拉；Esc 也只收下拉
  await page.locator('#topbar-title').click();
  await expect(pop(page, 'owner')).toBeHidden();
  await expect(drawer).toBeVisible();
  await openPop(page, 'type');
  await page.keyboard.press('Escape');
  await expect(pop(page, 'type')).toBeHidden();
  await expect(drawer).toBeVisible();
  await filterButton.click();
  const chips = page.locator('#work-flt-applied .flt-chip');
  await expect(chips).toHaveText([/^負責人：程式助手、小測|^負責人：小測、程式助手/, /^狀態：進行中/]);

  // 點窄條加回
  await page.locator('.bcol-strip[data-wf-add="受阻"]').click();
  await showsCards(page, '丙乙己甲');
  await expect(page.locator('.bcol-strip')).toHaveCount(3);

  // 重新整理還在；別的專案各記各的
  await page.goto(server.url + '/p/main/work');
  await expect(page.locator('.ctile')).toHaveCount(4);
  await page.goto(server.url + '/p/second/work');
  await expect(filterButton).toHaveText('篩選 ▾');
  await page.goto(server.url + '/p/main/work');
  await expect(page.locator('.ctile')).toHaveCount(4);
  await page.locator('#work-flt-applied [data-flt-rm="owner"]').click();
  await expect(chips).toHaveCount(1);

  // 全部清除、沒有負責人、全選與清除（打字找時只選看得到的）
  await filterButton.click();
  await drawer.locator('.flt-actions [data-flt-clear]').click();
  await showsCards(page, '丁丙乙己戊甲');
  await expect(drawer).toBeVisible();
  await tick(page, 'owner', 'none');
  await showsCards(page, '戊');
  await page.locator('[data-wf-all="owner"]').click();
  await showsCards(page, '丁丙乙己戊甲');
  await page.locator('[data-wf-none="owner"]').click();
  await expect(button(page, 'owner')).toHaveText('負責人');
  await page.locator('[data-wf-find]').fill('小測');
  await page.locator('[data-wf-all="owner"]').click();
  await showsCards(page, '乙');
  await page.locator('[data-wf-none="owner"]').click();

  // 類型只有工作、決策；舊的阻塞卡算工作
  await openPop(page, 'type');
  await expect(drawer.locator('[data-wf="type"]')).toHaveCount(2);
  await expect(count(page, 'type', '工作')).toHaveText('6');
  await tick(page, 'type', '決策');
  await showsCards(page, '');
  await option(page, 'type', '工作').click();
  await showsCards(page, '丁丙乙己戊甲');
  await option(page, 'type', '工作').click();
  await option(page, 'type', '決策').click();

  // 時間單選：選完就收；自訂日期出兩格
  await tick(page, 'time', 'stale3d');
  await showsCards(page, '己');
  await expect(pop(page, 'time')).toBeHidden();
  await tick(page, 'time', 'custom');
  await expect(pop(page, 'time').locator('[data-flt-m-from]')).toBeVisible();
  await tick(page, 'time', 'today');
  await showsCards(page, '丁丙乙戊甲');
  await expect(filterButton).toContainText('篩選 · 1');
  await tick(page, 'time', '');
  await expect(filterButton).toHaveText('篩選 ▴');
  await filterButton.click();
  await expect(drawer).toBeHidden();

  // 搜尋框：找標題
  await page.locator('#card-q').fill('沒人');
  await showsCards(page, '戊');
});

test('篩選：移除標籤後焦點接續，按鈕寫成可展開而不是選單', async ({ page, server }) => {
  await seed(server);
  await openApp(page, server, '/p/main/work');
  await page.locator('[data-view="B"]:visible').click();
  const filterButton = page.locator('#tb-page [data-tb-filter]');
  await filterButton.click();
  const owner = page.locator('[data-wf-open="owner"]');
  await expect(owner).not.toHaveAttribute('aria-haspopup', /.+/);
  await expect(owner).toHaveAttribute('aria-expanded', 'false');
  await expect(owner).toHaveAttribute('aria-controls', 'wf-pop-owner');
  await owner.click();
  await expect(owner).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('#wf-pop-owner')).toHaveAttribute('role', 'group');
  await page.keyboard.press('Escape');
  await expect(owner).toBeFocused();

  // 勾三欄：已套用標籤三個
  await tick(page, 'status', '進行中');
  await tick(page, 'type', '工作');
  await tick(page, 'owner', 'none');
  await page.keyboard.press('Escape');
  await filterButton.click();
  const chips = page.locator('#work-flt-applied .flt-chip');
  await expect(chips).toHaveCount(3);
  const remove = (key: string) => page.locator(`#work-flt-applied [data-flt-rm="${key}"]`);
  const keys = await page
    .locator('#work-flt-applied [data-flt-rm]')
    .evaluateAll(els => els.map(el => el.getAttribute('data-flt-rm')!));

  // 移除中間的 → 焦點到下一個標籤的 ×；移除最後一個 → 回「篩選」入口
  await remove(keys[1]!).click();
  await expect(chips).toHaveCount(2);
  await expect(remove(keys[2]!)).toBeFocused();
  await remove(keys[2]!).click();
  await expect(chips).toHaveCount(1);
  await expect(remove(keys[0]!)).toBeVisible();
  await remove(keys[0]!).click();
  await expect(chips).toHaveCount(0);
  await expect(filterButton).toBeFocused();

  // 全部清除 → 回「篩選」入口
  await filterButton.click();
  await tick(page, 'status', '進行中');
  await tick(page, 'type', '工作');
  await page.keyboard.press('Escape');
  await filterButton.click();
  await expect(chips).toHaveCount(2);
  await page.locator('#work-flt-applied [data-flt-clear]').click();
  await expect(chips).toHaveCount(0);
  await expect(filterButton).toBeFocused();
});

test('以前存的篩選換成新的欄與類型；英文標籤', async ({ page, server }) => {
  await seed(server);
  await page.addInitScript(() =>
    localStorage.setItem(
      'aigile-switch-work-flt',
      JSON.stringify({
        預設專案: { owners: [], types: ['阻塞', '人類紀錄'], sts: ['待整理', '受阻'], time: '' },
      }),
    ),
  );
  await openApp(page, server, '/p/main/work');
  const chips = page.locator('#work-flt-applied .flt-chip');
  await expect(chips).toHaveText([/^狀態：待處理、卡住/, /^類型：工作/]);
  await page.addInitScript(() => localStorage.setItem('aigile-lang', 'en'));
  await page.reload();
  await expect(chips).toHaveText([/^Status: To do/, /^Type: Task/]);
  await expect(page.locator('#tb-page [data-tb-filter]')).toContainText('Filter');
});

test('窄版：篩選在頁面裡打開，不左右捲', async ({ page, server }) => {
  await seed(server);
  await page.setViewportSize({ width: 375, height: 800 });
  await openApp(page, server, '/p/main/work');
  await page.locator('#page-work .m-flt-btn[data-flt-toggle]').click();
  const drawer = page.locator('#work-flt-drawer');
  await expect(drawer).toBeVisible();
  await expect(drawer.locator('#card-q')).toBeVisible();
  await tick(page, 'status', '受阻');
  await expect(drawer).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
});

test('today filters the work list by linked message activity and displays its time', async ({
  page,
  server,
}) => {
  const owner = await server.createAdmin();
  const create = (title: string) =>
    call<{ cardId: string }>(server, owner, '/api/cards', 'POST', {
      title,
      project: PROJECT,
      requestId: requestId(),
    });
  const activeTitle = 'Old card with a new reply';
  const quietTitle = 'Old card without replies';
  const active = await create(activeTitle);
  const quiet = await create(quietTitle);
  const { messageId } = await call<{ messageId: string }>(server, owner, '/api/messages', 'POST', {
    project: PROJECT,
    cardId: active.cardId,
    requestId: requestId(),
    text: 'A new reply today',
  });
  const earlier = new Date(Date.now() - 10 * 86_400_000).toISOString();
  sql(
    server,
    'UPDATE cards SET updated_at = ?, created_at = ? WHERE title IN (?, ?)',
    earlier,
    earlier,
    activeTitle,
    quietTitle,
  );
  sql(
    server,
    'DELETE FROM card_log WHERE card_seq IN (SELECT seq FROM cards WHERE title IN (?, ?))',
    activeTitle,
    quietTitle,
  );

  const details = (cardId: string) =>
    call<{ updatedAt: string; lastActivityAt: string; messageIds: string[] }>(
      server,
      owner,
      `/api/cards/${cardId}`,
    );
  const stamped = await details(active.cardId);
  expect(stamped.updatedAt).toBe(earlier);
  expect(stamped.messageIds).toContain(messageId);
  expect(Date.parse(stamped.lastActivityAt)).toBeGreaterThan(Date.parse(stamped.updatedAt));
  expect((await details(quiet.cardId)).lastActivityAt).toBe(earlier);

  await openApp(page, server, '/p/main/work');
  await page.locator('[data-view=A]:visible').click();
  const activeRow = page.locator(`.crow[data-card="${active.cardId}"]`);
  const quietRow = page.locator(`.crow[data-card="${quiet.cardId}"]`);
  await expect(activeRow).toBeVisible();
  await expect(quietRow).toBeVisible();
  await page.locator('#tb-page [data-tb-filter]').click();
  await tick(page, 'time', 'today');
  await expect(quietRow).toHaveCount(0);
  const timestamp = activeRow.locator('.crow-time');
  await expect(timestamp).toHaveText(/^今天 \d{2}:\d{2}$/);
  await expect(timestamp).toHaveAttribute('title', '最後有動靜');

  await tick(page, 'time', '');
  await expect(quietRow).toBeVisible();
  await expect(timestamp).not.toHaveAttribute('title', '最後有動靜');
});
