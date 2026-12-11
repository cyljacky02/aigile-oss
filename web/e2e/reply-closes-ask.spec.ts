// 用「回覆」回了 [需確認]，「要你處理」馬上移走；已回過再按選項鈕不重複發文（PLAT-697）
import { expect } from '@playwright/test';
import { call, openApp, requestId, setup } from './board-helpers';
import { react, test } from './server';

const PROJECT = '預設專案';

test('回覆訊息後，收件匣的 [需確認] 立刻消失，選項鈕不會再多發一則', async ({ page, server }) => {
  test.skip(!react, '舊畫面本來就會標已回覆（只有 React 補）');
  const s = await setup(server);
  const asked = await call(server, s.ai, '/api/messages', 'POST', {
    requestId: requestId(),
    project: PROJECT,
    text: '[需確認] 今天要上線嗎？\n選項：\nA. 上線\nB. 先不上線',
    recipientIds: [s.meId],
    replyFrom: [s.meId],
  });
  const repliesTo = async () =>
    ((await call(server, s.token, '/api/messages?limit=50')).items as { replyToMessageId?: string }[]).filter(
      m => m.replyToMessageId === asked.messageId,
    ).length;

  // 先開著收件匣，讓「等人決定」清單載入
  await openApp(page, server, '/p/main/inbox');
  await expect(page.locator(`[data-response-item="message:${asked.messageId}"]`)).toBeVisible();
  // 用畫面內導覽（不重新載入）到訊息頁，下面回覆完再回來看
  await page.locator('[data-nav="messages"]:visible').first().click();
  const team = await call(server, s.token, '/api/team-status');
  expect((team.decisions as { messageId?: string }[]).some(d => d.messageId === asked.messageId)).toBe(true);

  // 在訊息頁用「回覆」回
  await expect(page).toHaveURL(/\/messages/);
  const row = page.locator(`#msg-${asked.messageId}`);
  await row.hover();
  await row.getByRole('button', { name: '回覆' }).click();
  await expect(page.locator('.reply-bar')).toBeVisible();
  await page.locator('.composer textarea').fill('選 A。可以請 UX 順便看一下');
  await page
    .locator('.composer')
    .getByRole('button', { name: /送出|Send/ })
    .click();
  await expect.poll(repliesTo).toBe(1);

  // 伺服器那邊已不在等人決定
  await expect
    .poll(async () => {
      const t = await call(server, s.token, '/api/team-status');
      return (t.decisions as { messageId?: string }[]).some(d => d.messageId === asked.messageId);
    })
    .toBe(false);

  // 不重新載入，回收件匣：那則已經不在
  await page.locator('[data-nav="inbox"]:visible').first().click();
  await expect(page.locator(`[data-response-item="message:${asked.messageId}"]`)).toHaveCount(0);

  // 再按選項鈕送出：不會多一則
  await page.goto(`${server.url}/p/main/messages`);
  const again = page.locator(`#msg-${asked.messageId}`);
  const send = again.locator('[data-q-send]');
  if (await send.count()) {
    await again.locator('[data-q-opt="A"]').click();
    await send.click();
  }
  expect(await repliesTo()).toBe(1);
});

test('別處已經回過，收件匣還沒更新時按選項鈕：提示一下，不重複發文', async ({ page, server }) => {
  test.skip(!react, '舊畫面本來就會標已回覆（只有 React 補）');
  const s = await setup(server);
  const asked = await call(server, s.ai, '/api/messages', 'POST', {
    requestId: requestId(),
    project: PROJECT,
    text: '[需確認] 今天要上線嗎？\n選項：\nA. 上線\nB. 先不上線',
    recipientIds: [s.meId],
    replyFrom: [s.meId],
  });
  const repliesTo = async () =>
    ((await call(server, s.token, '/api/messages?limit=50')).items as { replyToMessageId?: string }[]).filter(
      m => m.replyToMessageId === asked.messageId,
    ).length;
  // 模擬未收到即時事件的收件匣，提交時仍可向伺服器查最新狀態。
  await page.route('**/api/live', route => route.fulfill({ status: 404 }));
  await openApp(page, server, '/p/main/inbox');
  await page.locator(`[data-response-item="message:${asked.messageId}"] .attention-question`).click();
  const row = page.locator(`[data-conf-row="${asked.messageId}"]`);
  await row.locator('[data-q-opt="A"]').click();
  // 另一個視窗（這裡用 API）先回了
  await call(server, s.token, '/api/messages', 'POST', {
    requestId: requestId(),
    project: PROJECT,
    text: '[回覆] 選 A',
    replyToMessageId: asked.messageId,
  });
  expect(await repliesTo()).toBe(1);
  await row.locator('[data-q-send]').click();
  await expect(page.getByTestId('toast').filter({ hasText: '已經回覆過' })).toBeVisible();
  expect(await repliesTo()).toBe(1);
});
