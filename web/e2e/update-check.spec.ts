// 原 scripts/update-check-ui-test.js：管理頁「有新版本」提示（375；不連 GitHub，查詢結果用假回應）
import { expect } from '@playwright/test';
import { test } from './server';
import { noHScroll, ok, tokenLogin } from './settings-helpers';

const NEXT = '9.9.0';
const URL_NEXT = `https://github.com/cyljacky02/aigile-oss-alansid/releases/tag/v${NEXT}`;

test('有新版本提示：版本與說明連結、系統與備份、按 × 這一版不再提醒', async ({ page, server }) => {
  const code = (await ok(server, null, '/api/join', 'POST', { name: '王小明', role: 'PO' })).token;
  // 用裝置登入：登入碼開頁會換成裝置，換頁太快會打斷交換
  const boss = (await ok(server, null, '/api/auth/code', 'POST', { code })).token;
  await page.route('**/api/admin/update-check', route =>
    route.fulfill({
      json: { enabled: true, current: '1.0.0', newer: { version: NEXT, name: '新版', url: URL_NEXT } },
    }),
  );
  await page.setViewportSize({ width: 375, height: 800 });
  await tokenLogin(page, server, boss, '/members');

  const banner = page.locator('.upd-banner');
  await expect(banner).toContainText(`有新版本 v${NEXT}（目前 v1.0.0）`);
  await expect(banner.locator('a')).toHaveAttribute('href', URL_NEXT);
  await expect(banner.locator('a')).toHaveAttribute('rel', 'noopener noreferrer');
  expect(await noHScroll(page)).toBe(true);

  await page.goto(`${server.url}/admin/system`);
  await expect(page.locator('#page-work')).toContainText(/目前 v[\d.]+ · 有新版本/);
  await expect(banner).toBeVisible();

  await page.locator('[data-upd-hide]').click();
  await expect(banner).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.adm-main')).toBeVisible();
  await expect(page.locator('#page-work')).toContainText(/目前 v[\d.]+ · 有新版本/);
  await expect(banner).toHaveCount(0);
});
