// 看板上的寫入（舊版 public/ 與新版 dist/ 共跑）：拖曳、驗收通過、批次改狀態、母子卡、自訂欄
// 拖曳與缺原因的部分轉自 card-columns-ui-test、board-scroll-ui-test；寫入一律問伺服器核對
import { expect, type Page } from '@playwright/test';
import { call, openApp, requestId, setup, sql } from './board-helpers';
import { admin, passwordLogin, test, type Server } from './server';

const PROJECT = '預設專案';
type Setup = Awaited<ReturnType<typeof setup>>;

async function createCard(server: Server, s: Setup, title: string, status = '待處理') {
  const card = await call(server, s.token, '/api/cards', 'POST', {
    requestId: requestId(),
    project: PROJECT,
    title,
    ownerId: s.aiId,
    status: status === '進行中' ? '進行中' : '待處理',
  });
  return card.cardId as string;
}

/** AI 做完、還沒有人驗收 */
async function doneCard(server: Server, s: Setup, title: string, by = s.aiId) {
  const id = await createCard(server, s, title);
  sql(
    server,
    "UPDATE cards SET status = '已完成', done_by = ?, done_at = ? WHERE title = ?",
    by,
    new Date().toISOString(),
    title,
  );
  return id;
}

const get = (server: Server, s: Setup, id: string) => call(server, s.token, `/api/cards/${id}`);
const tile = (page: Page, id: string) => page.locator(`.ctile[data-card="${id}"]`);
const column = (page: Page, status: string) => page.locator(`.bcol[data-col="${status}"]`);

const order = (page: Page, status: string) =>
  column(page, status)
    .locator('.ctile')
    .evaluateAll(tiles => tiles.map(x => (x as HTMLElement).dataset.card));

async function showBoard(page: Page, server: Server, lang = 'zh') {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openApp(page, server, '/p/main/work', lang);
  await page.locator('[data-view="B"]:visible').click();
  await expect(page.locator('.board')).toBeVisible();
}

test('拖曳：改狀態、拖到已完成＝驗收通過、拖到卡住會打開卡片', async ({ page, server }) => {
  const s = await setup(server);
  const moving = await createCard(server, s, '拖到進行中');
  const blocked = await createCard(server, s, '拖到卡住');
  const done = await doneCard(server, s, '拖到已完成');
  await showBoard(page, server);
  await page.setViewportSize({ width: 2200, height: 900 });
  await expect(tile(page, moving)).toHaveAttribute('draggable', 'true');

  await tile(page, moving).dragTo(column(page, '進行中'));
  await expect(column(page, '進行中').locator(`[data-card="${moving}"]`)).toBeVisible();
  expect((await get(server, s, moving)).status).toBe('進行中');

  await tile(page, done).dragTo(column(page, '已完成'));
  await expect(column(page, '已完成').locator(`[data-card="${done}"]`)).toBeVisible();
  expect((await get(server, s, done)).verified).toBeTruthy();

  await tile(page, blocked).dragTo(column(page, '受阻'));
  await expect.poll(async () => (await get(server, s, blocked)).status).toBe('受阻');
  await expect(page.locator('#card-drawer')).toContainText('拖到卡住');
});

async function createFlowCard(server: Server, s: Setup) {
  const project = encodeURIComponent(PROJECT);
  await call(server, s.token, `/api/projects/${project}/flow-v2`, 'PUT', { on: true });
  const workflow = await call(server, s.token, `/api/projects/${project}/workflow`);
  await call(server, s.token, `/api/projects/${project}/workflow`, 'PUT', {
    mode: 'configured',
    baseRevision: workflow.revision,
    repositories: [],
    flows: [
      {
        id: 'f1',
        name: 'flow',
        cardTypes: [],
        isDefault: true,
        emergency: false,
        steps: [
          {
            id: 's1',
            name: '開發',
            scope: 'card',
            completion: 'manual',
            dependsOn: [],
            skipWhen: 'never',
            when: 'always',
            conditions: { before: [], pass: [] },
            approval: { required: false, count: 1, allowAuthor: false, eligibleIds: [] },
            version: 2,
            action: 'custom',
            assignee: { kind: 'person', id: s.aiId },
          },
          {
            id: 's2',
            name: '測試',
            scope: 'card',
            completion: 'manual',
            dependsOn: ['s1'],
            skipWhen: 'never',
            when: 'always',
            conditions: { before: [], pass: [] },
            approval: { required: false, count: 1, allowAuthor: false, eligibleIds: [] },
            version: 2,
            action: 'custom',
            assignee: { kind: 'person', id: s.aiId },
          },
        ],
      },
    ],
  });
  return createCard(server, s, '流程控制卡');
}

test('流程卡拖曳可取消，再跳步並保留流程記錄', async ({ page, server }, testInfo) => {
  const s = await setup(server);
  const id = await createFlowCard(server, s);
  await showBoard(page, server);
  await page.setViewportSize({ width: 1280, height: 900 });
  const card = tile(page, id);
  await expect(card).toHaveAttribute('draggable', 'true');
  await card.hover();
  await page.screenshot({ path: testInfo.outputPath('flow-card.png') });
  await expect(card.locator('[role="tooltip"]')).toContainText('拖曳後可選擇');
  await expect(card.locator('[role="tooltip"]')).toBeVisible();
  const before = await get(server, s, id);
  await card.dragTo(column(page, '進行中'));
  let dialog = page.getByRole('dialog', { name: '跳到某一步' });
  await expect(dialog).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('flow-jump-dialog.png') });
  await dialog.getByRole('button', { name: '取消' }).click();
  expect((await get(server, s, id)).status).toBe(before.status);
  await card.dragTo(column(page, '進行中'));
  dialog = page.getByRole('dialog', { name: '跳到某一步' });
  await dialog.locator('textarea').fill('測試拖曳跳步');
  await dialog.getByRole('button', { name: '確定' }).click();
  await expect(dialog).toBeHidden();
  expect(JSON.stringify(await get(server, s, id))).toContain('測試拖曳跳步');
});

test('流程卡英文提示', async ({ page, server }) => {
  const s = await setup(server);
  const id = await createFlowCard(server, s);
  await showBoard(page, server, 'en');
  const card = tile(page, id);
  await card.hover();
  await expect(card.locator('[role="tooltip"]')).toContainText('Drag to choose');
});

test('流程卡狀態選單使用同一個跳步視窗', async ({ page, server }) => {
  const s = await setup(server);
  const id = await createFlowCard(server, s);
  await showBoard(page, server);
  await tile(page, id).click();
  await page.locator('#card-drawer .st-menu summary').click();
  await page.locator('#card-drawer [data-act="set-st"][data-st="進行中"]').click();
  const dialog = page.getByRole('dialog', { name: '跳到某一步' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(dialog).toBeHidden();
});

test('流程卡：沒有流程管理權限只能在欄內排，唯讀成員不能拖', async ({ page, server }) => {
  const s = await setup(server);
  const id = await createFlowCard(server, s);
  const joined = await call(server, '', '/api/join', 'POST', {
    name: '一般成員',
    role: 'BA',
    username: 'board.member',
    password: admin.password,
    passwordAgain: admin.password,
  });
  const member = joined.participant.participantId;
  await call(server, s.token, `/api/participants/${member}/projects`, 'PUT', { projects: [PROJECT] });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(server.url);
  await passwordLogin(page, 'board.member', admin.password);
  await expect(page.getByTestId('app')).toBeVisible();
  await page.goto(server.url + '/p/main/work');
  await page.locator('[data-view="B"]:visible').click();
  const card = tile(page, id);
  const above = await createCard(server, s, '排在上面的卡');
  await expect(tile(page, above)).toBeVisible();
  await card.hover();
  await expect(card.locator('[role="tooltip"]')).toContainText('沒有流程管理權限，不能換欄');
  // 欄內可以排，換欄不行
  await card.dragTo(column(page, '進行中'));
  await expect(page.getByRole('dialog', { name: '跳到某一步' })).toHaveCount(0);
  await expect(column(page, '進行中').locator('[data-card]')).toHaveCount(0);
  await card.dragTo(tile(page, above), { targetPosition: { x: 60, y: 4 } });
  await expect.poll(() => order(page, '待處理')).toEqual([id, above]);
  await call(server, s.token, '/api/members/matrix', 'PUT', {
    changes: [{ id: member, readOnlyIn: [PROJECT] }],
  });
  await page.reload();
  await page.locator('[data-view="B"]:visible').click();
  await expect(card).toHaveAttribute('draggable', 'false');
  await card.hover();
  await expect(card.locator('[role="tooltip"]')).toContainText('唯讀');
});

test('流程卡拖到已完成可直接結案', async ({ page, server }) => {
  const s = await setup(server);
  const id = await createFlowCard(server, s);
  await showBoard(page, server);
  await page.setViewportSize({ width: 2200, height: 900 });
  const card = tile(page, id);
  await expect(card).toHaveAttribute('draggable', 'true');
  await card.dragTo(column(page, '已完成'));
  const dialog = page.getByRole('dialog', { name: '直接結案' });
  await dialog.locator('textarea').fill('測試直接結案');
  await dialog.getByRole('button', { name: '確定' }).click();
  await expect(dialog).toBeHidden();
  expect((await get(server, s, id)).status).toBe('已完成');
});

test('「等確認」欄：驗收通過一張、勾選一起驗收；自己做完的要別人驗', async ({ page, server }) => {
  const s = await setup(server);
  const ids = [];
  for (const n of [1, 2, 3]) ids.push(await doneCard(server, s, `做完 ${n}`));
  const mine = await doneCard(server, s, '我做完的', s.meId);
  await showBoard(page, server);
  await expect(tile(page, mine).locator('.done-self')).toHaveText('你完成的，要別人驗');

  await tile(page, ids[0]!).locator('[data-done-ok]').click();
  await expect(page.getByTestId('toast').or(page.locator('#toast'))).toContainText(`${ids[0]} 驗收通過`);
  await expect(column(page, '已完成').locator(`[data-card="${ids[0]}"]`)).toBeVisible();
  await expect(page.locator('#card-drawer')).toHaveCount(0);
  expect((await get(server, s, ids[0]!)).verified).toBeTruthy();

  const bar = column(page, '待確認').locator('.done-batch');
  await expect(bar.locator('[data-done-batch]')).toBeDisabled();
  await bar.locator('[data-done-all]').check();
  await expect(bar.locator('[data-done-batch]')).toHaveText('驗收通過（2）');
  await expect(page.locator('#card-drawer')).toHaveCount(0);
  await bar.locator('[data-done-batch]').click();
  await expect(page.locator('.confirm-root')).toContainText('把 2 張標為驗收通過？');
  await page.locator('.confirm-root .btn.primary, .confirm-root .btn.danger').click();
  await expect(column(page, '已完成').locator('[data-card]')).toHaveCount(3);
  for (const id of ids) expect((await get(server, s, id)).verified).toBeTruthy();
  expect((await get(server, s, mine)).verified).toBeFalsy();
});

test('勾選多張批次改狀態；結案要寫原因', async ({ page, server }) => {
  const s = await setup(server);
  const a = await createCard(server, s, '批次甲');
  const b = await createCard(server, s, '批次乙');
  await showBoard(page, server);
  const bar = page.locator('.card-status-batch');
  await expect(bar).toHaveCount(0);
  for (const id of [a, b]) await page.locator(`[data-board-status-check="${id}"]`).check();
  await expect(page.locator('#card-drawer')).toHaveCount(0);
  await expect(bar.locator('strong')).toHaveText('已選 2 張');

  await bar.locator('.st-menu summary').click();
  await bar.locator('[data-board-status="進行中"]').click();
  const form = page.locator('#card-status-form');
  await expect(form).toContainText('將 2 張卡改為「進行中」');
  await page.locator('[form="card-status-form"]').click();
  await expect(column(page, '進行中').locator('[data-card]')).toHaveCount(2);
  await expect(bar).toHaveCount(0);
  for (const id of [a, b]) expect((await get(server, s, id)).status).toBe('進行中');

  await page.locator(`[data-board-status-check="${a}"]`).check();
  await bar.locator('.st-menu summary').click();
  await bar.locator('[data-board-status="已完成"]').click();
  await expect(page.locator('[form="card-status-form"]')).toBeDisabled();
  await form.locator('textarea[name="reason"]').fill('不做了');
  await page.locator('[form="card-status-form"]').click();
  await expect(form).toHaveCount(0);
  expect((await get(server, s, a)).status).toBe('已完成');
});

test('勾選的卡加到母卡、復原、開新母卡、移出母卡', async ({ page, server }) => {
  const s = await setup(server);
  const parent = await createCard(server, s, '母卡');
  const child = await createCard(server, s, '子卡');
  await showBoard(page, server);
  const parentOf = async () => (await get(server, s, child)).parent?.cardId ?? null;
  const check = page.locator(`[data-board-status-check="${child}"]`);

  await check.check();
  await page.locator('[data-family-batch="pick"]').click();
  const form = page.locator('#family-pick-form');
  await form.locator(`input[name="ids"][value="${parent}"]`).check();
  await page.locator('[form="family-pick-form"]').click();
  await expect(tile(page, child).locator('.family-badge.is-child')).toHaveText(`↑ ${parent}`);
  expect(await parentOf()).toBe(parent);

  await page.locator('#toast-act').click();
  await expect.poll(parentOf).toBe(null);

  await check.check();
  await page.locator('[data-family-batch="pick"]').click();
  await form.locator('input[name="ids"][value="_new"]').check();
  await form.locator('input[name="title"]').fill('新開的母卡');
  await page.locator('[form="family-pick-form"]').click();
  await expect.poll(parentOf).not.toBe(null);
  expect((await get(server, s, (await parentOf())!)).title).toBe('新開的母卡');

  await check.check();
  await page.locator('[data-family-batch="remove"]').click();
  await expect.poll(parentOf).toBe(null);
});

test('專案自訂欄：照設定分欄，拖到同一類別的另一欄記下是哪一欄', async ({ page, server }) => {
  const s = await setup(server);
  const card = await createCard(server, s, '寫程式的卡', '進行中');
  for (const [i, name] of ['寫程式', '測試中'].entries())
    sql(
      server,
      'INSERT INTO project_statuses (project, name, category, position, color) VALUES (?, ?, ?, ?, ?)',
      PROJECT,
      name,
      '進行中',
      20 + i,
      '#2563eb',
    );
  const info = (await call(server, s.token, '/api/projects')).items.find(
    (p: { id: string }) => p.id === PROJECT,
  );
  test.skip(!info?.visibility, '這個專案沒有自訂欄功能');
  await showBoard(page, server);
  const testing = page.locator('.bcol[aria-label="測試中"]');
  await expect(testing).toBeVisible();
  await tile(page, card).dragTo(testing);
  await expect(testing.locator(`[data-card="${card}"]`)).toBeVisible();
  expect((await get(server, s, card)).statusName).toBe('測試中');
});

test('英文批次操作', async ({ page, server }) => {
  const s = await setup(server);
  const a = await createCard(server, s, 'card a');
  await showBoard(page, server, 'en');
  await page.locator(`[data-board-status-check="${a}"]`).check();
  const bar = page.locator('.card-status-batch');
  await expect(bar.locator('strong')).toHaveText('1 selected');
  await expect(bar).toContainText('Add to parent…');
  await bar.locator('[data-board-status-clear]').click();
  await expect(bar).toHaveCount(0);
});

test('窄版不能拖', async ({ page, server }) => {
  const s = await setup(server);
  const a = await createCard(server, s, '手機上的卡', '進行中');
  await page.setViewportSize({ width: 375, height: 800 });
  await openApp(page, server, '/p/main/work');
  await page.locator('[data-view="B"]:visible').click();
  await expect(tile(page, a)).toHaveAttribute('draggable', 'false');
});
