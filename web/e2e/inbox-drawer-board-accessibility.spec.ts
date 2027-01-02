import path from 'node:path';
import { expect, type Page } from '@playwright/test';
import { call, openApp, reviewCard, setup } from './board-helpers';
import { noHScroll, tokenLogin } from './settings-helpers';
import { test } from './server';

const PROJECT = '預設專案';
async function shot(page: Page, name: string) {
  const dir = process.env.PLAT845_SHOTS;
  if (dir) await page.screenshot({ path: path.join(dir, `after-${name}.png`), animations: 'disabled' });
}

test('inbox keeps loaded tasks and retries only the source that failed', async ({ page, server }) => {
  const fixture = await setup(server);
  await reviewCard(server, fixture, PROJECT, '已載入的驗收卡');
  let failReviews = true;
  let reviewRequests = 0;
  let teamRequests = 0;
  // Live updates read everything again, which would also end the failure. This is about the button
  await page.route('**/api/live', route => route.fulfill({ status: 404, json: {} }));
  await page.route('**/api/team-status', async route => {
    teamRequests++;
    await route.continue();
  });
  await page.route('**/api/reviews/mine', async route => {
    reviewRequests++;
    if (failReviews) await route.fulfill({ status: 503, json: { error: { message: 'fixture' } } });
    else await route.continue();
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await openApp(page, server, '/p/main/inbox');
  const inbox = page.getByTestId('inbox-page');
  const loadedTask = inbox.getByRole('button', { name: '已載入的驗收卡', exact: true });
  await expect(loadedTask).toBeVisible();
  const retry = inbox.getByRole('button', { name: '重試程式碼審查' });
  await expect(retry).toBeVisible({ timeout: 15_000 });
  await expect(inbox.getByRole('status')).toContainText('程式碼審查');
  await expect(inbox.getByText('目前沒有', { exact: true })).toHaveCount(0);
  expect(await noHScroll(page)).toBe(true);
  await shot(page, 'inbox');
  const before = reviewRequests;
  const teamBefore = teamRequests;
  failReviews = false;
  await retry.focus();
  await page.keyboard.press('Enter');
  await expect(retry).toHaveCount(0);
  expect(reviewRequests).toBeGreaterThan(before);
  expect(teamRequests).toBe(teamBefore);
  await expect(loadedTask).toBeVisible();
});

test('inbox distinguishes loading and total failure from confirmed empty', async ({ page, server }) => {
  const token = await server.createAdmin();
  const endpointPaths = new Set([
    '/api/cards',
    '/api/team-status',
    '/api/response-items',
    '/api/suggestions',
    '/api/notifications',
    '/api/me/notices',
    '/api/join-requests',
    '/api/skills',
    '/api/reviews/mine',
    '/api/flow-qa',
    '/api/flow-v2/overdue',
    '/api/flow-v2/delegated',
    '/api/project-creation-requests',
  ]);
  let release!: () => void;
  const paused = new Promise<void>(resolve => {
    release = resolve;
  });
  let fail = true;
  await page.route(
    url => endpointPaths.has(url.pathname),
    async route => {
      await paused;
      if (fail) await route.fulfill({ status: 503, json: { error: { message: 'fixture' } } });
      else await route.continue();
    },
  );
  await page.addInitScript(() => localStorage.setItem('aigile-lang', 'zh'));
  await tokenLogin(page, server, token, '/p/main/inbox');
  const inbox = page.getByTestId('inbox-page');
  const status = inbox.locator('[data-inbox-status]');
  await expect(status).toHaveText('載入中…');
  await expect(inbox.locator('.inbox-fetch-skeleton')).toBeVisible();
  release();
  await expect(status).toContainText('載入失敗');
  await expect(inbox.getByText('這不代表沒事。請重試載入。')).toBeVisible();
  await expect(inbox.getByText('目前沒有', { exact: true })).toHaveCount(0);
  fail = false;
  await inbox.getByRole('button', { name: '全部重試' }).focus();
  await page.keyboard.press('Enter');
  await expect(status).toHaveText('目前沒有');
  await expect(inbox.getByText('目前沒有要你處理的事。')).toBeVisible();
});

test('board opens from its title and restores focus after the card drawer closes', async ({
  page,
  server,
}) => {
  const token = await server.createAdmin();
  const title = '確認待辦畫面與鍵盤操作';
  const card = await call<{ cardId: string }>(server, token, '/api/cards', 'POST', {
    project: PROJECT,
    title,
    reason: '在桌面看板確認開卡、勾選和返回焦點。',
    requestId: 'keyboard-board-tile',
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await openApp(page, server, '/p/main/work');
  await page.locator('[data-view="B"]:visible').click();
  const tile = page.locator(`.ctile[data-card="${card.cardId}"]`);
  await expect(tile).toBeVisible();
  const drawer = page.getByTestId('card-drawer');
  const checkbox = tile.getByRole('checkbox', { name: `選取 ${card.cardId}` });
  const open = tile.getByRole('button', { name: `開啟 ${card.cardId}：${title}` });
  await checkbox.focus();
  await page.keyboard.press('Space');
  await expect(checkbox).toBeChecked();
  await expect(drawer).toHaveCount(0);
  await page.keyboard.press('Space');
  await expect(checkbox).not.toBeChecked();
  await open.focus();
  await shot(page, 'board');
  await page.keyboard.press('Space');
  const heading = drawer.getByRole('heading', { name: title });
  await expect(heading).toBeFocused();
  expect(await noHScroll(page)).toBe(true);
  await shot(page, 'drawer');
  await page.keyboard.press('Shift+Tab');
  await expect(drawer.locator(':focus')).toHaveCount(1);
  const controls = await drawer
    .locator('button:visible, input:visible, textarea:visible, a[href]:visible')
    .count();
  for (let i = 0; i <= controls; i++) {
    await page.keyboard.press('Tab');
    await expect(drawer.locator(':focus')).toHaveCount(1);
  }
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(open).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(heading).toBeFocused();
  const changeStatus = drawer.getByText('改狀態', { exact: false }).first();
  await changeStatus.click();
  await expect(drawer.locator('details.st-menu')).toHaveAttribute('open', '');
  await page.keyboard.press('Escape');
  await expect(drawer.locator('details.st-menu')).not.toHaveAttribute('open', '');
  await expect(changeStatus).toBeFocused();
  await drawer.getByTestId('card-drawer-close').click();
  await expect(open).toBeFocused();
  await tile.click({ position: { x: 2, y: 2 } });
  await expect(heading).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(open).toBeFocused();
});
