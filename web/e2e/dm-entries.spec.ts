// 別處打開私訊的入口：我的頭像列、專案 ⋯ 開關私訊、本專案角色區（舊版 public/ 與新版 dist/ 共跑）
import { expect, type Page } from '@playwright/test';
import { call, openApp, setup } from './board-helpers';
import { test, type Server } from './server';

const PJ = '預設專案';
const dmOn = async (server: Server, token: string) =>
  (await call(server, token, '/api/projects')).items.find((p: { id: string }) => p.id === PJ).dm?.on ?? false;
const confirm = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).click();

test('專案 ⋯ 開放與關閉私訊，寫進伺服器', async ({ page, server }) => {
  const s = await setup(server);
  await openApp(page, server, '/admin/projects');
  const more = page.getByRole('button', { name: `${PJ} 的更多動作` });
  await more.click();
  await page.getByRole('menuitem', { name: /開放成員私訊自己的 AI…/ }).click();
  await confirm(page, '開放');
  await expect.poll(() => dmOn(server, s.token)).toBe(true);
  await more.click();
  const off = page.getByRole('menuitem', { name: /關閉私訊…/ });
  await expect(off).toContainText(/已開放 · \d\d\/\d\d .+ 打開/);
  await off.click();
  await confirm(page, '關閉私訊');
  await expect.poll(() => dmOn(server, s.token)).toBe(false);
});

test('本專案角色與我的頭像：打開私訊並打好開頭', async ({ page, server }) => {
  test.setTimeout(60_000);
  const s = await setup(server);
  await call(server, s.token, `/api/projects/${encodeURIComponent(PJ)}/dm`, 'PUT', { on: true });
  let allowParticipants!: () => void;
  const participants = new Promise<void>(resolve => (allowParticipants = resolve));
  await page.route('**/api/participants', async route => {
    await participants;
    await route.continue();
  });
  const discuss = page.locator(`[data-pr-new="${PJ}"]`);
  try {
    await openApp(page, server, '/admin/roles');
    await expect(page.getByRole('heading', { name: '角色', exact: true })).toBeVisible();
    await expect(discuss).toHaveCount(0);
  } finally {
    allowParticipants();
  }
  await discuss.click();
  await expect(page.locator('#dm-input')).toHaveValue('我想要一個新角色：');

  await page.goto(`${server.url}/p/main/work`);
  await page.locator('[data-dm-close]:visible').click();
  await page.locator('.av-btn:visible').click();
  await page.locator('#av-menu .av-head').click();
  await page.locator('[data-set-av="ask"]').click();
  await expect(page.locator('#dm-input')).toHaveValue('幫我做一個頭像：');
  await expect(page).toHaveURL(/\/p\/main\/work$/); // 面板開在原頁

  // 更換成文字頭像、再換回上一張
  const avatar = async () =>
    (await call(server, s.token, '/api/participants')).items.find(
      (p: { participantId: string }) => p.participantId === s.meId,
    ).avatar ?? '';
  await page.locator('.av-btn:visible').click();
  await page.locator('#av-menu .av-head').click();
  await page.locator('[data-change-avatar]').click();
  await page.getByRole('button', { name: '文字／表情符號' }).click();

  await page.locator('.modal input[maxlength]').last().fill('貓');
  await page.getByRole('button', { name: '儲存', exact: true }).last().click();
  await expect.poll(avatar).toBe('貓');
});
