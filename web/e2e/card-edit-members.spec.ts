// 編輯卡片的「負責人」「等誰」只列這張卡專案的成員；原本是別專案的人照樣顯示並標明
import { expect, type Page } from '@playwright/test';
import { call, openApp, requestId, setup, sql } from './board-helpers';
import { admin as adminUser, test, type Server } from './server';

const field = (page: Page, label: string) => page.locator(`#card-edit button[aria-label^="${label}"]`);
const option = (page: Page, id: string) => page.locator(`.ui-sel-pop [role="option"][data-value="${id}"]`);

test('編輯卡片只列同專案成員，別專案的原負責人標明可改掉', async ({ page, server }) => {
  const s = await setup(server);
  const join = async (name: string, project: string) => {
    const r = await call(server, s.token, '/api/join', 'POST', { name, role: 'PG' });
    const id = r.participant.participantId as string;
    await call(server, s.token, `/api/participants/${id}/projects`, 'PUT', { projects: [project] });
    return id;
  };
  const inside = await join('同專案的人', '預設專案');
  const outside = await join('別專案的人', '第二專案');
  const card = (
    await call(server, s.token, '/api/cards', 'POST', {
      requestId: requestId(),
      project: '預設專案',
      title: '選人的卡',
      type: '工作',
    })
  ).cardId as string;

  await page.setViewportSize({ width: 1280, height: 860 });
  await openApp(page, server, '/p/main/work');
  await page.locator('[data-view="B"]:visible').click();
  const edit = async () => {
    await page.locator(`.ctile[data-card="${card}"]`).click();
    await page.locator('#card-drawer [data-act="edit"]').first().click();
  };

  await edit();
  for (const label of ['負責人', '等誰']) {
    await field(page, label).click();
    await expect(option(page, inside)).toHaveCount(1);
    await expect(option(page, s.aiId)).toHaveCount(1);
    await expect(option(page, outside)).toHaveCount(0);
    await page.keyboard.press('Escape');
  }

  // 原本的負責人已經不在這個專案（直接改暫存庫做出這個狀態）
  sql(server, 'UPDATE cards SET owner_id = ? WHERE title = ?', outside, '選人的卡');
  await page.goto(server.url + '/p/main/work');
  await page.locator('[data-view="B"]:visible').click();
  await edit();
  await expect(field(page, '負責人')).toContainText('別專案的人（不在這個專案）');
  await field(page, '負責人').click();
  await option(page, inside).click();
  await page.locator('[data-testid="card-edit-save"]').click();
  await expect
    .poll(async () => (await call(server, s.token, `/api/cards/${card}`)).owner?.participantId)
    .toBe(inside);
});

test('已加入專案但沒設角色的管理員可以指派，沒加入的管理員不列', async ({ page, server }) => {
  const s = await setup(server);
  const admin = async (name: string, projects: string[]) => {
    const r = await call(server, s.token, '/api/join', 'POST', { name });
    const id = r.participant.participantId as string;
    if (projects.length) await call(server, s.token, `/api/participants/${id}/projects`, 'PUT', { projects });
    sql(server, 'UPDATE participants SET is_admin = 1 WHERE id = ?', id); // 任免要再驗證身分，這裡直接設
    return id;
  };
  const joined = await admin('已加入的管理員', ['預設專案']);
  const outside = await admin('沒加入的管理員', []);
  const people = (await call(server, s.token, '/api/participants')).items;
  const find = (id: string) => people.find((p: { participantId: string }) => p.participantId === id);
  expect(find(joined).projects).toEqual(['預設專案']);
  expect(find(joined).projectRoles['預設專案']).toBeFalsy();
  expect(find(outside).projects).toEqual([]);

  await page.setViewportSize({ width: 1280, height: 860 });
  await openApp(page, server, '/p/main/work');
  await page.locator('[data-tb-card-new]').click();
  const modal = page.getByTestId('new-card-form');
  await modal.locator('[name="title"]').fill('給管理員的卡');
  await modal.locator('button[aria-label^="負責人"]').click();
  await expect(option(page, s.aiId)).toHaveCount(1);
  await expect(option(page, outside)).toHaveCount(0);
  await expect(option(page, joined)).toHaveCount(1);
  await option(page, joined).click();
  await page.getByTestId('new-card-submit').click();
  const saved = async () =>
    (await call(server, s.token, '/api/cards')).items.find(
      (c: { title: string }) => c.title === '給管理員的卡',
    );
  await expect.poll(async () => (await saved())?.owner?.participantId).toBe(joined);

  await page.goto(server.url + '/p/main/work');
  await page.locator('[data-view="B"]:visible').click();
  await page.locator(`.ctile[data-card="${(await saved()).cardId}"]`).click();
  await page.locator('#card-drawer [data-act="edit"]').first().click();
  await expect(field(page, '負責人')).not.toContainText('不在這個專案');
  for (const label of ['負責人', '等誰']) {
    await field(page, label).click();
    await expect(option(page, joined)).toHaveCount(1);
    await expect(option(page, outside)).toHaveCount(0);
    await page.keyboard.press('Escape');
  }
});

/** 帶工作區標頭呼叫 */
async function scoped(server: Server, token: string, workspace: string, path: string, body?: unknown) {
  const response = await fetch(server.url + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      'X-Aigile-Workspace': workspace,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json();
  expect(response.ok, `${path} ${response.status} ${JSON.stringify(data)}`).toBe(true);
  return data;
}

test('次工作區：已加入的管理員與成員可以指派，唯讀與沒加入的不列', async ({ page, server }) => {
  await server.createAdmin();
  const { token } = await server.post('/api/auth/password', adminUser);
  await server.post('/api/auth/reauth', { password: adminUser.password }, token);
  const ws = (await scoped(server, token, 'default', '/api/workspaces', { name: '第二區' })).id as string;
  const person = async (name: string) => {
    const id = (await server.post('/api/join', { name })).participant.participantId as string;
    await scoped(server, token, ws, `/api/workspaces/${ws}/members`, { participantId: id });
    return id;
  };
  const [member, viewer, outside] = [
    await person('一般成員'),
    await person('唯讀成員'),
    await person('沒加入的人'),
  ];
  const project = (
    await scoped(server, token, ws, '/api/projects', { name: '次區專案', slug: 'second-assign' })
  ).id as string;
  const members = `/api/projects/${encodeURIComponent(project)}/members`;
  await scoped(server, token, ws, members, { participantIds: [member] });
  await scoped(server, token, ws, members, { participantIds: [viewer], role: 'viewer' });
  const meId = (await scoped(server, token, ws, '/api/me')).participantId as string;

  await page.addInitScript(id => sessionStorage.setItem('aigile-workspace', id), ws);
  await page.setViewportSize({ width: 1280, height: 860 });
  await openApp(page, server, '/p/second-assign/work');
  await page.locator('[data-tb-card-new]').click();
  const modal = page.getByTestId('new-card-form');
  await modal.locator('[name="title"]').fill('次區的卡');
  await modal.locator('button[aria-label^="負責人"]').click();
  await expect(option(page, meId)).toHaveCount(1);
  await expect(option(page, member)).toHaveCount(1);
  await expect(option(page, viewer)).toHaveCount(0);
  await expect(option(page, outside)).toHaveCount(0);
  await option(page, meId).click();
  await page.getByTestId('new-card-submit').click();
  const saved = async () =>
    (await scoped(server, token, ws, '/api/cards')).items.find(
      (c: { title: string }) => c.title === '次區的卡',
    );
  await expect.poll(async () => (await saved())?.owner?.participantId).toBe(meId);

  await page.goto(server.url + '/p/second-assign/work');
  await page.locator('[data-view="B"]:visible').click();
  await page.locator(`.ctile[data-card="${(await saved()).cardId}"]`).click();
  await page.locator('#card-drawer [data-act="edit"]').first().click();
  await expect(field(page, '負責人')).not.toContainText('不在這個專案');
  await field(page, '負責人').click();
  await expect(option(page, viewer)).toHaveCount(0);
  await expect(option(page, outside)).toHaveCount(0);
  await option(page, member).click();
  await field(page, '等誰').click();
  await option(page, meId).click();
  await page.locator('[data-testid="card-edit-save"]').click();
  await expect
    .poll(async () => {
      const card = await scoped(server, token, ws, `/api/cards/${(await saved()).cardId}`);
      return [card.owner?.participantId, card.waitFor?.participantId];
    })
    .toEqual([member, meId]);
});
