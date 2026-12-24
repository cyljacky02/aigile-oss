// 成員異動後，側欄「我的專案」不用重新整理網頁就要跟著變
import { expect, type Page } from '@playwright/test';
import { admin, test, type Server } from './server';
import { ok, tokenLogin } from './settings-helpers';

test.use({ actionTimeout: 10_000, locale: 'zh-TW', viewport: { width: 1280, height: 800 } });

const sideProject = (page: Page, id: string) =>
  page.locator(`#desktop-projects [data-testid="side-project"][data-id="${id}"]`);

const newProject = async (server: Server, token: string, name: string) =>
  ((await ok(server, token, '/api/projects', 'POST', { name })) as { id: string }).id;

test('membership-live-refresh: 管理員把自己加進專案，側欄馬上出現', async ({ page, server }) => {
  await server.createAdmin();
  // 第一位管理員是 PO（跨專案角色，自動在所有專案），所以另外找一位 QA 當管理員
  const { token: boss } = await server.post('/api/auth/password', admin);
  await ok(server, boss, '/api/auth/reauth', 'POST', { password: admin.password });
  const pj = await newProject(server, boss, 'testing');
  const second = await server.post('/api/join', { name: 'SecondAdmin', role: 'QA' });
  const id = second.participant.participantId as string;
  await ok(server, boss, `/api/participants/${id}/workspace-role`, 'PUT', { role: 'admin' });
  // 沒有即時通道的環境（Cloudflare）：只靠自己的寫入更新畫面
  await page.route('**/api/live', route => route.fulfill({ status: 404, json: {} }));
  await tokenLogin(page, server, second.token);
  await expect(page.locator('#desktop-projects .hs-empty')).toBeVisible();
  await page.evaluate(() => {
    history.pushState(null, '', '/members');
    dispatchEvent(new PopStateEvent('popstate'));
  });
  await page.locator(`[data-pm-proj="${pj}"]`).click();

  await page.locator('[data-pm-pick]').click();
  await page.locator(`[data-pm-picksel="${id}"]`).check();
  await page.getByTestId('pm-pick-myrole').click();
  await page.locator('.ui-sel-pop [role="option"]').nth(1).click();
  await page.locator('[data-pm-pick-ok]').click();
  await expect(page.locator('.pm-table')).toContainText('SecondAdmin');

  await page.goBack(); // 站內返回，不重新載入
  await expect(sideProject(page, pj)).toBeVisible();
});

test('membership-live-refresh: 別人把我加進、移出專案，我的側欄即時跟著變', async ({ page, server }) => {
  const boss = await server.createAdmin();
  const pj = await newProject(server, boss, 'testing');
  const joined = await server.post('/api/join', { name: 'LiveMember', role: 'QA' });
  const id = joined.participant.participantId as string;
  const live = page.waitForResponse(r => r.url().endsWith('/api/live') && r.ok());
  await tokenLogin(page, server, joined.token);
  await live;
  await expect(page.locator('#desktop-projects .hs-empty')).toBeVisible();
  await expect(sideProject(page, pj)).toHaveCount(0);

  const save = (projects: string[]) =>
    ok(server, boss, '/api/members/matrix', 'PUT', { changes: [{ id, projects }] });
  await save([pj]);
  await expect(sideProject(page, pj)).toBeVisible();
  await save([]);
  await expect(sideProject(page, pj)).toHaveCount(0);
});

test('membership-live-refresh: 背景重讀我的資料失敗時，留著目前畫面', async ({ page, server }) => {
  const boss = await server.createAdmin();
  const live = page.waitForResponse(r => r.url().endsWith('/api/live') && r.ok());
  await tokenLogin(page, server, boss);
  await live;
  await expect(page.locator('#desktop-projects')).toBeVisible();
  await page.route('**/api/me', route => route.fulfill({ status: 503, json: { error: { code: 'BUSY' } } }));
  const failed = page.waitForResponse(r => r.url().endsWith('/api/me') && r.status() === 503);
  await newProject(server, boss, 'testing');
  await failed;
  await page.waitForTimeout(300); // 等失敗結果畫出來
  await expect(page.locator('#desktop-projects')).toBeVisible();
});

test('membership-live-refresh: 沒有即時通道，我的資料又先被別的操作重讀過，新專案的舊訊息仍會補上', async ({
  page,
  server,
}) => {
  const boss = await server.createAdmin();
  const first = await newProject(server, boss, 'first');
  const second = await newProject(server, boss, 'second');
  const say = (project: string, text: string) =>
    ok(server, boss, '/api/messages', 'POST', { requestId: `m-${text}`, project, text });
  await say(first, 'first-old');
  await say(second, 'second-old');
  const joined = await server.post('/api/join', { name: 'PollMember', role: 'QA' });
  const id = joined.participant.participantId as string;
  const save = (projects: string[]) =>
    ok(server, boss, '/api/members/matrix', 'PUT', { changes: [{ id, projects }] });
  await save([first]);

  await page.clock.install();
  await page.route('**/api/live', route => route.fulfill({ status: 404, json: {} }));
  await tokenLogin(page, server, joined.token);
  // 先看過訊息頁：訊息已經在快取裡
  await sideProject(page, first).click();
  await page.getByTestId('nav-messages').click();
  await expect(page.getByText('first-old').first()).toBeVisible();

  await save([first, second]);
  // 換風格會單獨重讀我的資料，比定期更新早一步
  await page.getByRole('button', { name: 'PollMember 的個人選單' }).click();
  await page.getByRole('menuitem', { name: /個人設定/ }).click();
  const reread = page.waitForResponse(r => r.url().endsWith('/api/me') && r.ok());
  await page.locator('[data-style-opt="b"]').click();
  await reread;
  await page.keyboard.press('Escape');

  await page.clock.runFor(35_000); // 定期更新
  await page.locator('.side-brand').click();
  await sideProject(page, second).click();
  await page.getByTestId('nav-messages').click();
  await expect(page.getByText('second-old').first()).toBeVisible();

  // 被移出：這次沒有別的操作，只靠定期更新
  await save([first]);
  await page.locator('.side-brand').click();
  await expect(sideProject(page, second)).toBeVisible();
  await page.clock.runFor(35_000);
  await expect(sideProject(page, second)).toHaveCount(0);
});
