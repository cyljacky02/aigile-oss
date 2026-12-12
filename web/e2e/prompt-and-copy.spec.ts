// 卡號複製：等結果再回報；瀏覽器沒有剪貼簿時走退路，兩邊都失敗就講清楚、選單留著
import { expect } from '@playwright/test';
import { call, openApp, setup } from './board-helpers';
import { test } from './server';

test('卡號複製：成功才收選單，沒有剪貼簿物件時走退路，退路也失敗就提示手動複製', async ({ page, server }) => {
  const { token } = await setup(server);
  const card = await call<{ cardId: string }>(server, token, '/api/cards', 'POST', {
    title: '複製卡號的卡',
    project: '預設專案',
    requestId: 'copy-id-card',
  });
  await page.addInitScript(() => localStorage.setItem('aigile-lang', 'zh'));
  await openApp(page, server, '/p/main/work');
  await page.locator(`[data-card="${card.cardId}"]:visible`).first().click();
  const menu = page.locator('#card-drawer details.more-acts');
  const copy = menu.locator('[data-act="copy-id"]');
  const toast = page.getByTestId('toast');

  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async (t: string) => void ((window as unknown as { __c: string }).__c = t) },
      configurable: true,
    });
  });
  await menu.locator('summary').click();
  await copy.click();
  await expect(toast).toContainText(`已複製 ${card.cardId}`);
  await expect(menu).not.toHaveAttribute('open', '');
  expect(await page.evaluate(() => (window as unknown as { __c: string }).__c)).toBe(card.cardId);

  // 沒有剪貼簿物件（例如 http 自架）：改用舊作法，一樣複製得到
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    document.execCommand = () => true;
  });
  await menu.locator('summary').click();
  await copy.click();
  await expect(toast).toContainText(`已複製 ${card.cardId}`);

  // 退路也失敗：提示手動複製，選單不收
  await page.evaluate(() => {
    document.execCommand = () => false;
  });
  await menu.locator('summary').click();
  await copy.click();
  await expect(toast).toContainText('無法自動複製');
  await expect(toast).toContainText(card.cardId);
  await expect(menu).toHaveAttribute('open', '');
});
