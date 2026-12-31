// 欄內上下排卡片：拖曳、選單、篩選、跨欄落點、別人的畫面跟著變
import { expect, type Page } from '@playwright/test';
import { call, openApp, requestId, setup, sql } from './board-helpers';
import { test, type Server } from './server';

const PROJECT = '預設專案';
type Setup = Awaited<ReturnType<typeof setup>>;

async function cards(server: Server, s: Setup, titles: string[], status = '待處理') {
  const ids: Record<string, string> = {};
  for (const title of titles) {
    const card = await call(server, s.token, '/api/cards', 'POST', {
      requestId: requestId(),
      project: PROJECT,
      title,
      ownerId: s.aiId,
      status,
    });
    ids[title] = card.cardId;
  }
  return ids;
}
const tile = (page: Page, id: string | undefined) => page.locator(`.ctile[data-card="${id}"]`);
const column = (page: Page, status: string) => page.locator(`.bcol[data-col="${status}"]`);
/** 欄裡由上到下的標題 */
const titles = async (page: Page, status = '待處理') =>
  (await column(page, status).locator('button.ctile-title').allTextContents()).join('');
const TOP = { targetPosition: { x: 60, y: 4 } };

async function showBoard(page: Page, server: Server) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openApp(page, server, '/p/main/work', 'zh');
  await page.locator('[data-view="B"]:visible').click();
  await expect(page.locator('.board')).toBeVisible();
}

test('上下拖：放在指到的位置、重新整理還在、改內容不跳位', async ({ page, server }, testInfo) => {
  const s = await setup(server);
  const id = await cards(server, s, ['甲', '乙', '丙']);
  await showBoard(page, server);
  await expect.poll(() => titles(page)).toBe('丙乙甲');

  // 拖到一半看得到插入線
  await tile(page, id.甲).hover();
  await page.mouse.down();
  // Playwright 要移兩次才會送出 dragover
  await tile(page, id.乙).hover({ position: { x: 60, y: 12 } });
  await tile(page, id.乙).hover({ position: { x: 64, y: 10 } });
  await expect(tile(page, id.乙)).toHaveClass(/drop-before/);
  await page.screenshot({ path: testInfo.outputPath('drop-line.png') });
  await page.mouse.up();
  await expect.poll(() => titles(page)).toBe('丙甲乙');
  await expect(page.locator('.drop-before, .drop-after')).toHaveCount(0);
  await expect(page.locator('#card-drawer')).toHaveCount(0);

  await tile(page, id.丙).dragTo(column(page, '待處理'), { targetPosition: { x: 60, y: 500 } });
  await expect.poll(() => titles(page)).toBe('甲乙丙');

  const latest = await call(server, s.token, `/api/cards/${id.丙}`);
  await call(server, s.token, `/api/cards/${id.丙}`, 'PATCH', { title: '丁', version: latest.version });
  await expect.poll(() => titles(page)).toBe('甲乙丁');
  await page.reload();
  await page.locator('[data-view="B"]:visible').click();
  await expect.poll(() => titles(page)).toBe('甲乙丁');
});

test('拖到別欄：落在放開的位置；備忘也能在欄內排', async ({ page, server }) => {
  const s = await setup(server);
  const doing = await cards(server, s, ['一', '二'], '進行中');
  const id = await cards(server, s, ['甲', '乙']);
  await showBoard(page, server);
  await tile(page, id.甲).dragTo(tile(page, doing.一), TOP);
  await expect.poll(() => titles(page, '進行中')).toBe('二甲一');
  await expect(tile(page, id.甲).locator('button.ctile-title')).toHaveText('甲');
  expect((await call(server, s.token, `/api/cards/${id.甲}`)).status).toBe('進行中');

  const note = await call(server, s.token, '/api/cards', 'POST', {
    requestId: requestId(),
    project: PROJECT,
    title: '備忘事項',
    type: '人類紀錄',
  });
  await expect.poll(() => titles(page)).toBe('備忘事項乙');
  await tile(page, id.乙).dragTo(tile(page, note.cardId), TOP);
  await expect.poll(() => titles(page)).toBe('乙備忘事項');
  await tile(page, note.cardId).dragTo(tile(page, id.乙), TOP);
  await expect.poll(() => titles(page)).toBe('備忘事項乙');
});

test('選單：鍵盤上移下移、到頂不能再移、不會打開卡片', async ({ page, server }) => {
  const s = await setup(server);
  const id = await cards(server, s, ['甲', '乙', '丙']);
  await showBoard(page, server);
  const menu = page.locator(`[data-order-menu="${id.甲}"]`);
  await menu.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-order="down"]')).toBeDisabled();
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('[data-order="up"]')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => titles(page)).toBe('丙甲乙');
  await expect(menu).toBeFocused();
  await menu.click();
  await page.locator('[data-order="top"]').click();
  await expect.poll(() => titles(page)).toBe('甲丙乙');
  await expect(page.locator('#card-drawer')).toHaveCount(0);
  await menu.click();
  await expect(page.locator('[data-order="up"]')).toBeDisabled();
});

test('窄版用選單排；另一個視窗跟著變', async ({ page, server, context }, testInfo) => {
  const s = await setup(server);
  const id = await cards(server, s, ['甲', '乙', '丙']);
  await showBoard(page, server);
  const other = await context.newPage();
  await other.setViewportSize({ width: 1440, height: 900 });
  await other.goto(server.url + '/p/main/work');
  await other.locator('[data-view="B"]:visible').click();
  await expect.poll(() => titles(other)).toBe('丙乙甲');

  await page.setViewportSize({ width: 390, height: 800 });
  await page.locator('[data-mcol="待處理"]').click();
  await page.locator(`[data-order-menu="${id.甲}"]`).click();
  await page.screenshot({ path: testInfo.outputPath('narrow-menu.png') });
  await page.locator('[data-order="top"]').click();
  await expect.poll(() => titles(page)).toBe('甲丙乙');
  await expect.poll(() => titles(other), { timeout: 5_000 }).toBe('甲丙乙');
});

test('篩選中也能排：緊貼看得到的那張，藏起來的不動', async ({ page, server }) => {
  const s = await setup(server);
  const id = await cards(server, s, ['找乙', '藏', '找甲']);
  await showBoard(page, server);
  const list = async () =>
    (await call(server, s.token, `/api/cards?project=${encodeURIComponent(PROJECT)}&status=open`)).items
      .sort((a: { boardOrder: number }, b: { boardOrder: number }) => b.boardOrder - a.boardOrder)
      .map((c: { title: string }) => c.title);
  await page.locator('input[type="search"]:visible').first().fill('找');
  await expect.poll(() => titles(page)).toBe('找甲找乙');
  await tile(page, id.找甲).dragTo(column(page, '待處理'), { targetPosition: { x: 60, y: 500 } });
  await expect.poll(() => titles(page)).toBe('找乙找甲');
  expect(await list()).toEqual(['藏', '找乙', '找甲']);
});

test('專案有「待整理」欄時，拖到待處理會改狀態並落在放開的位置', async ({ page, server }) => {
  const s = await setup(server);
  const raw = await cards(server, s, ['待分類'], '待整理');
  const id = await cards(server, s, ['甲', '乙']);
  const board = `/api/projects/${encodeURIComponent(PROJECT)}/statuses`;
  await call(server, s.token, board, 'POST', { name: '排隊', category: '進行中' });
  await showBoard(page, server);
  await page.setViewportSize({ width: 2200, height: 900 });
  // 專案自己的欄還沒讀到之前，待整理和待處理的卡都在同一欄
  await expect(column(page, '待整理').locator(`[data-card="${raw.待分類}"]`)).toBeVisible();
  await tile(page, raw.待分類).dragTo(tile(page, id.甲), TOP);
  await expect.poll(() => titles(page)).toBe('乙待分類甲');
  expect((await call(server, s.token, `/api/cards/${raw.待分類}`)).status).toBe('待處理');
});

test.describe('看板上限 6', () => {
  test.use({ env: { AIGILE_BOARD_LIMIT: '6' } });

  test('做完還沒驗收、排在最上面的舊卡，重新整理仍載得到', async ({ page, server }) => {
    const s = await setup(server);
    const old = await cards(server, s, ['很久沒動', '另一張'], '進行中');
    await cards(server, s, ['1', '2', '3', '4', '5', '6', '7', '8']);
    sql(
      server,
      "UPDATE cards SET status = '已完成', done_by = ?, done_at = updated_at, updated_at = '2026-01-01T00:00:00.000Z' WHERE title = '很久沒動'",
      s.aiId,
    );
    await call(server, s.token, `/api/cards/${old.很久沒動}/board-order`, 'PUT', {});
    await showBoard(page, server);
    await expect(column(page, '待確認').locator(`[data-card="${old.很久沒動}"]`)).toBeVisible();
    await expect.poll(() => titles(page)).toBe('8765');
    await expect(page.locator('.board-cap')).toContainText('還有 4 張未結案的卡沒顯示');
  });
});
