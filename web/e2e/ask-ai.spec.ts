// 請 AI 做頭像、跟 AI 討論新角色：打開私訊並打好開頭（舊版與新版共跑）
import { expect } from '@playwright/test';
import { call, openApp, setup } from './board-helpers';
import { test } from './server';

test('編輯 AI 的角色選單選「跟 AI 討論新角色」會打開私訊', async ({ page, server }) => {
  // 觸發按鈕上下都放不下完整選單，最後一項仍須能捲到並點選。
  await page.setViewportSize({ width: 1280, height: 740 });
  const s = await setup(server);
  await call(server, s.token, `/api/projects/${encodeURIComponent('預設專案')}/dm`, 'PUT', { on: true });
  await openApp(page, server, '/my-ai');
  await page
    .getByRole('button', { name: /新增 AI/ })
    .first()
    .click();
  await page.getByRole('button', { name: '角色範本' }).click();
  await expect(page.getByRole('listbox')).toBeInViewport({ ratio: 1 });
  await page.getByRole('option', { name: '＋ 跟 AI 討論新角色…' }).click();
  // 沒勾專案、能建的不只一個：先選要建在哪個專案
  await page.locator('[data-rp="預設專案"]').click();
  await expect(page.locator('#dm-input')).toHaveValue('我想要一個新角色：');
});
