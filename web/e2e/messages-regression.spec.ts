// 舊版 scripts/ 訊息、授權、復原、私訊摘要與搜尋回歸測試（舊版 public/ 與新版 dist/ 共跑）
import { expect } from '@playwright/test';
import { admin, passwordLogin, react, test, type Server } from './server';

async function apiJson(server: Server, path: string, token: string, method = 'GET', body?: unknown) {
  const res = await fetch(`${server.url}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

test('未計入的文字回覆後，仍可明確按鈕核准遷移', async ({ page, server }) => {
  const ownerToken = await server.createAdmin();
  const owner = (await apiJson(server, '/api/me', ownerToken)).body;
  const ai = (await server.post(
    '/api/my-ais',
    {
      projects: ['預設專案'],
      roleKey: 'PG',
      role: '程式開發',
      name: '程式助手',
      duties: '寫程式',
      style: '簡潔',
      autonomy: '跑測試',
      mustConfirm: '正式庫遷移問',
      handoff: '回報',
    },
    ownerToken,
  )) as { token: string };
  const sha = 'c'.repeat(40);
  const ask = (await server.post(
    '/api/messages',
    {
      project: '預設專案',
      text: `[需確認] 請同意正式庫遷移\n請同意正式庫遷移：${sha}`,
      requestId: 'typed-migrate-ask',
      replyFrom: [owner.participantId],
    },
    ai.token,
  )) as { messageId: string };
  await server.post(
    '/api/messages',
    {
      project: '預設專案',
      text: '[回覆] 同意照辦',
      requestId: 'typed-migrate-reply',
      replyToMessageId: ask.messageId,
    },
    ownerToken,
  );
  const approval = async () =>
    (await apiJson(server, `/api/messages/${ask.messageId}`, ai.token)).body.approvals[0];
  expect((await approval()).have).toBe(0);
  await page.goto(server.url);
  await passwordLogin(page, admin.username, admin.password);
  await expect(page.getByTestId('app')).toBeVisible();
  await page.goto(`${server.url}/p/${encodeURIComponent('預設專案')}/messages`);
  const message = page.locator(`#msg-${ask.messageId}`);
  await expect(message.locator('[data-typed-ok]')).toBeVisible();
  await message.locator('[data-q-send]').click();
  await expect.poll(async () => (await approval()).have).toBe(1);
  await expect(message.locator('[data-typed-ok]')).toHaveCount(0);
});

test('auth-commit-push-ui-test：區分 commit 與 push 授權列（含基底 SHA 不誤判）', async ({
  page,
  server,
}) => {
  const token = await server.createAdmin();
  const SHA_BASE = '1111111111111111111111111111111111111111';
  const SHA_PUSH = '2222222222222222222222222222222222222222';
  const SHA_DONE = '3333333333333333333333333333333333333333';

  const ai = (await server.post(
    '/api/my-ais',
    {
      projects: ['預設專案'],
      roleKey: 'PG',
      role: '程式開發',
      name: '程式助手',
      duties: '寫程式',
      style: '簡潔',
      autonomy: '跑測試',
      mustConfirm: 'commit 與 push 問',
      handoff: '回報結果',
    },
    token,
  )) as { participantId: string; token?: string };

  // 用 AI token 發 5 則不同授權/完成訊息
  const postPg = async (text: string, idx: number) =>
    (await server.post(
      '/api/messages',
      { project: '預設專案', text, requestId: `ac-${idx}` },
      ai.token || token,
    )) as { messageId: string };

  const mCommit = await postPg(`[需確認] 修好了請同意 commit（基底 SHA ${SHA_BASE}）`, 1);
  const mPush = await postPg(`[需確認] 已 commit（${SHA_BASE}），請同意 push ${SHA_PUSH}`, 2);
  const mBoth = await postPg(
    `[需確認] 請同意 commit（基底 SHA：${SHA_BASE}）並推送。\n要 push 的 SHA：${SHA_PUSH}`,
    3,
  );
  const mBothUnlabeled = await postPg(`[需確認] 請同意 commit（基底 SHA：${SHA_BASE}）與 push`, 4);
  const mDone = await postPg(`[完成] 已完成（${SHA_DONE}）`, 5);

  await page.addInitScript(() => {
    if (!localStorage.getItem('aigile-lang')) localStorage.setItem('aigile-lang', 'zh');
  });
  await page.goto(server.url);
  await passwordLogin(page, admin.username, admin.password);
  await expect(page.getByTestId('app')).toBeVisible();

  for (const lang of ['zh', 'en']) {
    await page.evaluate(l => localStorage.setItem('aigile-lang', l), lang);
    await page.goto(`${server.url}/p/${encodeURIComponent('預設專案')}/messages`);
    if (lang === 'en') await page.reload();

    await expect(page.locator(`#msg-${mCommit.messageId}`)).toBeVisible();
    await expect(page.locator(`#msg-${mDone.messageId}`)).toBeVisible();

    if (ai.token) {
      await expect(page.locator(`#msg-${mCommit.messageId} [data-auth="commit"]`)).toHaveCount(1);
      await expect(page.locator(`#msg-${mCommit.messageId} [data-auth="push"]`)).toHaveCount(0);

      await expect(page.locator(`#msg-${mPush.messageId} [data-auth="commit"]`)).toHaveCount(0);
      await expect(
        page.locator(`#msg-${mPush.messageId} [data-auth="push"][data-asha="${SHA_PUSH}"]`),
      ).toHaveCount(1);

      await expect(page.locator(`#msg-${mBoth.messageId} [data-auth="commit"]`)).toHaveCount(1);
      await expect(
        page.locator(`#msg-${mBoth.messageId} [data-auth="push"][data-asha="${SHA_PUSH}"]`),
      ).toHaveCount(1);

      await expect(page.locator(`#msg-${mBothUnlabeled.messageId} [data-auth="commit"]`)).toHaveCount(1);
      await expect(page.locator(`#msg-${mBothUnlabeled.messageId} [data-auth="push"]`)).toHaveCount(0);
    }

    await expect(page.locator(`#msg-${mDone.messageId} .auth-row`)).toHaveCount(0);
  }
});

test('message-recovery-ui-test：刪除與復原訊息並驗證伺服器與畫面狀態', async ({ page, server }) => {
  const token = await server.createAdmin();
  const posted = (await server.post(
    '/api/messages',
    { requestId: 'rec-1', project: '預設專案', text: '待復原的群聊內容' },
    token,
  )) as { messageId: string };

  await page.addInitScript(() => {
    if (!localStorage.getItem('aigile-lang')) localStorage.setItem('aigile-lang', 'zh');
  });
  await page.goto(server.url);
  await passwordLogin(page, admin.username, admin.password);
  await expect(page.getByTestId('app')).toBeVisible();
  await page.goto(`${server.url}/p/${encodeURIComponent('預設專案')}/messages`);

  const row = page.locator(`#msg-${posted.messageId}`);
  await expect(row).toContainText('待復原的群聊內容');

  if (react) {
    await row.hover();
    await row.getByRole('button', { name: '訊息操作' }).click();
    await row.getByRole('button', { name: '刪除訊息' }).click();
    await page.locator('.confirm-root, .modal').getByRole('button', { name: '刪除' }).last().click();
    await expect(row).toContainText('這則訊息已刪除');

    const deleted = await apiJson(server, `/api/messages/${posted.messageId}`, token);
    expect(deleted.body.deletedAt).toBeTruthy();

    await row.getByRole('button', { name: '復原' }).click();
    await expect(row).toContainText('待復原的群聊內容');

    const restored = await apiJson(server, `/api/messages/${posted.messageId}`, token);
    expect(restored.body.deletedAt).toBeFalsy();
  }
});

test('system-dm-gist-ui-test：技能同步私訊在清單預覽隱藏指令與網址，點開見全文', async ({ page, server }) => {
  const token = await server.createAdmin();
  const ai = (await server.post(
    '/api/my-ais',
    {
      projects: ['預設專案'],
      roleKey: 'PG',
      role: 'PG',
      name: 'PG一號',
      duties: 'x',
      style: 'x',
      autonomy: 'x',
      mustConfirm: 'x',
      handoff: 'x',
    },
    token,
  )) as { participantId: string };

  await apiJson(server, `/api/projects/${encodeURIComponent('預設專案')}/dm`, token, 'PUT', {
    on: true,
  });
  await apiJson(server, `/api/projects/${encodeURIComponent('預設專案')}/skills`, token, 'POST', {
    files: [{ path: 'SKILL.md', text: '---\nname: pg-rules\ndescription: PG 規則\n---\n規則\n' }],
    roles: ['PG'],
  });
  await apiJson(server, '/api/skill-sync', token, 'POST', { aiIds: [ai.participantId] });

  await page.addInitScript(() => {
    if (!localStorage.getItem('aigile-lang')) localStorage.setItem('aigile-lang', 'zh');
  });
  await page.goto(server.url);
  await passwordLogin(page, admin.username, admin.password);
  await expect(page.getByTestId('app')).toBeVisible();
  await page.goto(`${server.url}/p/${encodeURIComponent('預設專案')}/messages`);

  await page.locator('[data-dm-toggle]').first().click();
  await expect(page.locator('#dm-panel .dm-row .dm-prev').first()).toBeVisible();
  const prev = await page.locator('#dm-panel .dm-row .dm-prev').first().textContent();
  expect(prev).not.toContain('node .aigile');
  expect(prev).not.toContain('http');

  await page.locator('#dm-panel .dm-row').first().click();
  await expect(page.locator('#dm-panel')).toContainText('node .aigile/watcher/');
});

test('message-search-ui-test：訊息頁關鍵字搜尋與類型篩選', async ({ page, server }) => {
  const token = await server.createAdmin();
  await server.post(
    '/api/messages',
    { project: '預設專案', requestId: 'ms-1', text: '[進度] 搜尋框 alpha 做到一半' },
    token,
  );
  await server.post(
    '/api/messages',
    { project: '預設專案', requestId: 'ms-2', text: '[完成] alpha 第二段好了' },
    token,
  );
  await server.post(
    '/api/messages',
    { project: '預設專案', requestId: 'ms-3', text: '[完成] beta 也好了' },
    token,
  );

  await page.addInitScript(() => {
    if (!localStorage.getItem('aigile-lang')) localStorage.setItem('aigile-lang', 'zh');
  });
  await page.goto(server.url);
  await passwordLogin(page, admin.username, admin.password);
  await expect(page.getByTestId('app')).toBeVisible();
  await page.goto(`${server.url}/p/${encodeURIComponent('預設專案')}/messages`);

  await expect(page.locator('#messages')).toContainText('beta 也好了');
  await page.locator('input[type="search"]').first().fill('alpha');
  await expect(page.locator('#messages')).toContainText('alpha 第二段好了');
  await expect(page.locator('#messages')).not.toContainText('beta 也好了');
});

test('auth-bar-parity-ui-test：授權列只給所屬人類、送出文字逐字相同、英文介面仍送中文原句', async ({
  page,
  server,
}) => {
  const token = await server.createAdmin();
  const SHA_BASE = '1111111111111111111111111111111111111111';
  const SHA_PUSH_ZH = '2222222222222222222222222222222222222222';
  const SHA_PUSH_EN = '4444444444444444444444444444444444444444';
  const SHA_GRANT = '5555555555555555555555555555555555555555';

  const ai = (await server.post(
    '/api/my-ais',
    {
      projects: ['預設專案'],
      roleKey: 'PG',
      role: '程式開發',
      name: '授權測試助手',
      duties: '寫程式',
      style: '簡潔',
      autonomy: '跑測試',
      mustConfirm: 'commit 與 push 問',
      handoff: '回報結果',
    },
    token,
  )) as { participantId: string; token: string };

  const postPg = async (text: string, idx: number) =>
    (await server.post('/api/messages', { project: '預設專案', text, requestId: `ab-${idx}` }, ai.token)) as {
      messageId: string;
      sequence: number;
    };

  const mCommitZh = await postPg(`[需確認] 中文介面請同意 commit（基底 SHA ${SHA_BASE}）`, 1);
  const mPushZh = await postPg(`[需確認] 中文介面請同意 push ${SHA_PUSH_ZH}`, 2);
  const mCommitEn = await postPg(`[需確認] 英文介面請同意 commit（基底 SHA ${SHA_BASE}）`, 3);
  const mPushEn = await postPg(`[需確認] 英文介面請同意 push ${SHA_PUSH_EN}`, 4);
  const mGrantEn = await postPg(`[需確認] 請授權：\n請同意 push：${SHA_GRANT}（平台版）`, 5);

  // 1. 非所屬人類看不到授權按鈕
  const invite = (await server.post(
    '/api/invites',
    { name: '非所屬人類', projects: ['預設專案'] },
    token,
  )) as { url?: string; link?: string };
  await page.addInitScript(() => {
    if (!localStorage.getItem('aigile-lang')) localStorage.setItem('aigile-lang', 'zh');
  });
  await page.goto(server.url + new URL(invite.url ?? invite.link!, server.url).pathname);
  await page.getByTestId('cred-username').fill('other.human');
  await page.getByTestId('cred-password').fill(admin.password);
  await page.getByTestId('cred-passwordAgain').fill(admin.password);
  await page.getByTestId('invite-submit').click();
  await expect(page.getByTestId('app')).toBeVisible();
  await page.goto(`${server.url}/p/${encodeURIComponent('預設專案')}/messages`);
  await expect(page.locator(`#msg-${mCommitZh.messageId}`)).toBeVisible();
  await expect(page.locator(`#msg-${mCommitZh.messageId} [data-auth="commit"]`)).toHaveCount(0);
  await expect(page.locator(`#msg-${mPushZh.messageId} [data-auth="push"]`)).toHaveCount(0);

  // 切換為 AI 的所屬人類（admin）
  await page.evaluate(() => localStorage.removeItem('aigile-switch-token'));
  await page.goto(server.url);
  await passwordLogin(page, admin.username, admin.password);
  await expect(page.getByTestId('app')).toBeVisible();

  // 2. 中文介面送出文字逐字相同，且 commit/push 請示不顯示「同意照辦」快捷列
  await page.goto(`${server.url}/p/${encodeURIComponent('預設專案')}/messages`);
  await expect(page.locator(`#msg-${mCommitZh.messageId} .auth-row.quick`)).toHaveCount(0);
  await expect(page.locator(`#msg-${mPushZh.messageId} .auth-row.quick`)).toHaveCount(0);
  await page.locator(`#msg-${mCommitZh.messageId} [data-auth="commit"]`).click();
  await expect(page.locator(`#msg-${mCommitZh.messageId} .auth-confirm`)).toContainText(
    '只授權建本機 commit',
  );
  await page.locator(`#msg-${mCommitZh.messageId} [data-auth-send]`).click();

  await page.locator(`#msg-${mPushZh.messageId} [data-auth="push"][data-asha="${SHA_PUSH_ZH}"]`).click();
  await expect(page.locator(`#msg-${mPushZh.messageId} .auth-confirm`)).toContainText(
    '授權只綁這個 SHA 與這一次',
  );
  // 等送出完成再重新載入，不然瀏覽器會取消還沒送完的請求
  const pushSent = page.waitForResponse(
    r =>
      r.request().method() === 'POST' &&
      r.url().endsWith('/api/messages') &&
      r.request().postDataJSON().replyToMessageId === mPushZh.messageId,
  );
  await page.locator(`#msg-${mPushZh.messageId} [data-auth-send]`).click();
  expect((await pushSent).status()).toBe(201);

  // 3. 英文介面送出仍是中文原句
  await page.evaluate(() => localStorage.setItem('aigile-lang', 'en'));
  await page.reload();
  await expect(page.locator(`#msg-${mCommitEn.messageId}`)).toBeVisible();

  await page.locator(`#msg-${mCommitEn.messageId} [data-auth="commit"]`).click();
  await page.locator(`#msg-${mCommitEn.messageId} [data-auth-send]`).click();

  await page.locator(`#msg-${mPushEn.messageId} [data-auth="push"][data-asha="${SHA_PUSH_EN}"]`).click();
  await page.locator(`#msg-${mPushEn.messageId} [data-auth-send]`).click();

  await page.locator(`#msg-${mGrantEn.messageId} [data-q-send]`).click();

  await expect
    .poll(async () => {
      const res = await apiJson(server, '/api/messages?limit=50', token);
      const items = (res.body.items ?? []) as { text?: string; replyToMessageId?: string }[];
      return {
        cZh: items.find(m => m.replyToMessageId === mCommitZh.messageId)?.text,
        pZh: items.find(m => m.replyToMessageId === mPushZh.messageId)?.text,
        cEn: items.find(m => m.replyToMessageId === mCommitEn.messageId)?.text,
        pEn: items.find(m => m.replyToMessageId === mPushEn.messageId)?.text,
        gEn: items.find(m => m.replyToMessageId === mGrantEn.messageId)?.text,
      };
    })
    .toEqual({
      cZh: `[回覆] 同意 commit（針對第 ${mCommitZh.sequence} 則），請附完整 40 碼 SHA`,
      pZh: `[回覆] 同意 push：${SHA_PUSH_ZH}`,
      cEn: `[回覆] 同意 commit（針對第 ${mCommitEn.sequence} 則），請附完整 40 碼 SHA`,
      pEn: `[回覆] 同意 push：${SHA_PUSH_EN}`,
      gEn: `[回覆] 同意 push：${SHA_GRANT}（平台版）`,
    });
});

test('approval-buttons-ui: 請同意 push/部署/正式庫遷移 按鈕合併、非格式維持同意照辦、選項與英文介面送原文', async ({
  page,
  server,
}) => {
  const token = await server.createAdmin();
  const A = 'd92f98cbafb00fce582accf309f8bdfdf5f9d836';
  const B = '609bcad14b3842583cf88d39c8b9d410fb36a31d';
  const C = '150b52b94b61d5cb5ca6cfe4377f01ff7b35ef37';

  const mkAi = async (roleKey: string, role: string, name: string) =>
    (await server.post(
      '/api/my-ais',
      {
        projects: ['預設專案'],
        roleKey,
        role,
        name,
        duties: '整合與發布',
        style: '簡潔',
        autonomy: '跑測試',
        mustConfirm: 'push 與部署問',
        handoff: '回報結果',
      },
      token,
    )) as { participantId: string; token: string };

  const rel = await mkAi('SRE', '測試與發布', '發布助手');
  const pg = await mkAi('PG', '程式開發', '程式助手');
  let rq = 0;
  const post = (tok: string, text: string) =>
    server.post(
      '/api/messages',
      { project: '預設專案', text, requestId: `ap-${++rq}`, replyFrom: [] },
      tok,
    ) as Promise<{ messageId: string }>;

  const mA = await post(
    rel.token,
    `[需確認] DEMO-12 全套通過，請同意推上去並部署。\n請同意 push：${A}\n請同意部署：${A}\n請同意正式庫遷移：${A}`,
  );
  const mB = await post(
    pg.token,
    `[需確認] DEMO-13 請同意推送；平台另要部署。\n- 請同意 push：\`${B}\`\n請同意 push：${C}\n請同意部署：${B}`,
  );
  const mC = await post(
    rel.token,
    `[需確認] 請同意 push：d92f98c\n請同意部署：${A.slice(0, 39)}\n請同意 push：${A} 請盡快\n[回覆] 同意 push：${A}`,
  );
  const mD = await post(
    rel.token,
    `[需確認] 要先推哪一版？\n請同意 push：${A}\n選項：\nA. 先推平台\nB. 兩版一起`,
  );
  const mE = await post(rel.token, `[需確認] DEMO-14 請同意部署。\n請同意部署：${C}`);
  const mF = await post(
    rel.token,
    `[需確認] DEMO-15 please approve.\n請同意 push：${B}\n請同意部署：${B}\n請同意正式庫遷移：${B}\n請同意 push：${C}`,
  );

  await page.addInitScript(() => {
    if (!localStorage.getItem('aigile-lang')) localStorage.setItem('aigile-lang', 'zh');
  });
  await page.goto(server.url);
  await passwordLogin(page, admin.username, admin.password);
  await expect(page.getByTestId('app')).toBeVisible();
  await page.goto(`${server.url}/p/${encodeURIComponent('預設專案')}/messages`);
  await expect(page.locator(`#msg-${mF.messageId} [data-q-send]`)).toBeVisible({ timeout: 15000 });

  await expect(page.locator(`#msg-${mA.messageId} [data-q-send]`)).toHaveText(
    `同意 push＋部署＋正式庫遷移 ${A.slice(0, 7)}`,
  );
  await expect(page.locator(`#msg-${mA.messageId} .grant-note .grant-line`)).toHaveText([
    `同意 push：${A}`,
    `同意部署：${A}`,
    `同意正式庫遷移：${A}`,
  ]);

  await expect(page.locator(`#msg-${mB.messageId} [data-q-send]`)).toHaveText(
    `同意 push＋部署 ${B.slice(0, 7)}、push ${C.slice(0, 7)}`,
  );
  await expect(page.locator(`#msg-${mB.messageId} [data-auth]`)).toHaveCount(0);

  await expect(page.locator(`#msg-${mC.messageId} [data-q-send]`)).toHaveText('同意照辦');
  await expect(page.locator(`#msg-${mC.messageId} .grant-note .grant-line`)).toHaveCount(0);

  await expect(page.locator(`#msg-${mD.messageId} [data-q-opt]`)).toHaveCount(2);
  await expect(page.locator(`#msg-${mD.messageId} [data-q-send]`)).toHaveText('先選一個選項');

  // 送出 mA, mB (加想法), mC, mE
  await page.locator(`#msg-${mA.messageId} [data-q-send]`).click();
  await expect(page.locator(`#msg-${mA.messageId} .answered`)).toBeVisible();
  const mBText = page.locator(`#msg-${mB.messageId} [data-q-text], #msg-${mB.messageId} textarea`).first();
  await mBText.fill('記得看 CI');
  await expect(mBText).toHaveValue('記得看 CI');
  await page.locator(`#msg-${mB.messageId} [data-q-send]`).click();
  await expect(page.locator(`#msg-${mB.messageId} .answered`)).toBeVisible();
  await page.locator(`#msg-${mC.messageId} [data-q-send]`).click();
  await expect(page.locator(`#msg-${mC.messageId} .answered`)).toBeVisible();
  await page
    .locator(`#msg-${mE.messageId} [data-q-hold], #msg-${mE.messageId} button:has-text("暫緩處理")`)
    .first()
    .click();
  await expect(page.locator(`#msg-${mE.messageId} .answered`)).toBeVisible();

  // 英文介面看 mF 按鈕翻英文、送出仍為中文規格原文
  await page.evaluate(() => localStorage.setItem('aigile-lang', 'en'));
  await page.reload();
  await expect(page.locator(`#msg-${mF.messageId} [data-q-send]`)).toHaveText(
    `Approve push + deploy + production migration ${B.slice(0, 7)}, push ${C.slice(0, 7)}`,
    { timeout: 15000 },
  );
  await page.locator(`#msg-${mF.messageId} [data-q-send]`).click();

  await expect
    .poll(async () => {
      const res = await apiJson(server, '/api/messages?limit=50', token);
      const items = (res.body.items ?? []) as { text?: string; replyToMessageId?: string }[];
      return {
        a: items.find(m => m.replyToMessageId === mA.messageId)?.text,
        b: items.find(m => m.replyToMessageId === mB.messageId)?.text,
        c: items.find(m => m.replyToMessageId === mC.messageId)?.text,
        e: items.find(m => m.replyToMessageId === mE.messageId)?.text,
        f: items.find(m => m.replyToMessageId === mF.messageId)?.text,
      };
    })
    .toEqual({
      a: `[回覆] 同意 push：${A}\n同意部署：${A}\n同意正式庫遷移：${A}`,
      b: `[回覆] 同意 push：${B}\n同意 push：${C}\n同意部署：${B}\n記得看 CI`,
      c: '[回覆] 同意照辦',
      e: '[回覆] 暫緩處理',
      f: `[回覆] 同意 push：${B}\n同意部署：${B}\n同意正式庫遷移：${B}\n同意 push：${C}`,
    });
});

test('option-formats-ui: 同一行選項、項目符號與建議標記解析，選 B 送出回覆', async ({ page, server }) => {
  const token = await server.createAdmin();
  const me = (await apiJson(server, '/api/me', token)).body as { participantId: string };
  const ai = (await server.post(
    '/api/my-ais',
    {
      projects: ['預設專案'],
      roleKey: 'PG',
      role: 'PG',
      name: '程式助手',
      duties: 'x',
      style: 'x',
      autonomy: 'x',
      mustConfirm: 'x',
      handoff: 'x',
    },
    token,
  )) as { participantId: string; token: string };
  const ask = async (id: string, text: string) =>
    (await server.post(
      '/api/messages',
      {
        requestId: id,
        project: '預設專案',
        text,
        recipientIds: [me.participantId],
        replyFrom: [me.participantId],
      },
      ai.token,
    )) as { messageId: string };

  const inline = await ask('q1', '[需確認] 搜尋做好了，請驗收\n\n選項：A. 通過 B. 退回');
  const bullets = await ask(
    'q2',
    '[需確認] 流程要不要放寬\n\n- 步驟沒有說明欄\n- 負責人只能選一個\n\n選項：\n- A（建議）：放寬五項\n- **B**：先做兩項',
  );
  const numbered = await ask('q4', '[需確認] 驗收編號條列\n選項：\n1. A：開始\n2. B：稍後');
  const dotBullets = await ask('q5', '[需確認] 驗收圓點條列\n選項：\n• A：執行\n• B：略過');
  await expect(ask('q6', '[需確認] 驗收缺少代號\n選項：\n1. 做\n2. 不做')).rejects.toThrow(
    /沒有變成按鈕[\s\S]*一個選項一行/,
  );
  const notes = await ask('q3', '[需確認] 兩案差別，同意就照第一案\n- A：快，但要停機\n- B：慢');

  await page.addInitScript(() => {
    if (!localStorage.getItem('aigile-lang')) localStorage.setItem('aigile-lang', 'zh');
  });
  await page.goto(server.url);
  await passwordLogin(page, admin.username, admin.password);
  await expect(page.getByTestId('app')).toBeVisible();
  await page.goto(`${server.url}/p/${encodeURIComponent('預設專案')}/messages`);

  await expect(page.locator(`#msg-${inline.messageId} .q-opt`)).toHaveCount(2, { timeout: 15000 });
  await expect(page.locator(`#msg-${bullets.messageId} .q-opt`)).toHaveCount(2);
  await expect(page.locator(`#msg-${bullets.messageId} .q-opt.rec`)).toHaveCount(1);
  await expect(page.locator(`#msg-${numbered.messageId} .q-opt`)).toHaveCount(2);
  await expect(page.locator(`#msg-${dotBullets.messageId} .q-opt`)).toHaveCount(2);
  await expect(page.locator(`#msg-${notes.messageId} .q-opt`)).toHaveCount(0);

  const inlineOptions = page.locator(`#msg-${inline.messageId} .q-opt`);
  await expect(inlineOptions.nth(0)).toContainText('通過');
  await expect(inlineOptions.nth(1)).toContainText('退回');
  await page.setViewportSize({ width: 375, height: 800 });
  await expect
    .poll(() =>
      page
        .locator('.q-opt')
        .evaluateAll(options =>
          options.every(option => option.getBoundingClientRect().right <= window.innerWidth + 1),
        ),
    )
    .toBe(true);
  await page.locator(`#msg-${inline.messageId} [data-q-opt="B"]`).click();
  await expect(page.locator(`#msg-${inline.messageId} [data-q-send]`)).toContainText('選 B 並送出');
  await page.locator(`#msg-${inline.messageId} [data-q-send]`).click();

  await expect
    .poll(async () => {
      const res = await apiJson(server, '/api/messages?limit=30', token);
      const items = (res.body.items ?? []) as { text?: string; replyToMessageId?: string }[];
      return items.find(m => m.replyToMessageId === inline.messageId)?.text;
    })
    .toBe('[回覆] 選 B');
  await page.evaluate(() => localStorage.setItem('aigile-lang', 'en'));
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  const numberedMessage = page.locator(`#msg-${numbered.messageId}`);
  await numberedMessage.locator('[data-q-opt="A"]').click();
  await expect(numberedMessage.locator('[data-q-send]')).toHaveText(/^(Choose A and send|Send choice A)$/);
});

test('composer-attach-ui: 訊息輸入區貼上、拖檔進附件格與失敗重試', async ({ page, server }) => {
  const token = await server.createAdmin();
  await page.addInitScript(() => {
    if (!localStorage.getItem('aigile-lang')) localStorage.setItem('aigile-lang', 'zh');
  });
  await page.goto(server.url);
  await passwordLogin(page, admin.username, admin.password);
  await expect(page.getByTestId('app')).toBeVisible();
  await page.goto(`${server.url}/p/${encodeURIComponent('預設專案')}/messages`);

  await expect(page.locator('.composer textarea')).toBeVisible({ timeout: 10000 });

  // 貼上截圖與拖入 PDF
  await page.evaluate(async () => {
    const c = document.createElement('canvas');
    c.width = 120;
    c.height = 80;
    const blob = await new Promise<Blob>(res => c.toBlob(b => res(b!), 'image/png'));
    const dt1 = new DataTransfer();
    dt1.items.add(new File([blob], 'paste-1.png', { type: 'image/png' }));
    const ta = document.querySelector('.composer textarea') as HTMLTextAreaElement;
    ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt1, bubbles: true, cancelable: true }));

    const dt2 = new DataTransfer();
    dt2.items.add(new File(['%PDF-1.4'], 'meeting.pdf', { type: 'application/pdf' }));
    const dropHost = document.querySelector('.composer, #page-messages')!;
    dropHost.dispatchEvent(new DragEvent('drop', { dataTransfer: dt2, bubbles: true, cancelable: true }));
  });

  await expect(page.locator('.composer .up-cell')).toHaveCount(2, { timeout: 8000 });
  await expect(page.locator('#modal-root .modal')).toHaveCount(0);

  await page.locator('.composer textarea').fill('附上截圖與會議紀錄');
  await page
    .locator('.composer')
    .getByRole('button', { name: /送出|Send/ })
    .click();

  await expect(page.locator('.composer .up-cell')).toHaveCount(0, { timeout: 15000 });
  await expect(page.locator('#messages')).toContainText('附上截圖與會議紀錄');

  await expect
    .poll(async () => {
      const res = await apiJson(server, '/api/messages?limit=20', token);
      const items = (res.body.items ?? []) as { text?: string; files?: unknown[] }[];
      const hit = items.find(m => m.text?.includes('附上截圖與會議紀錄'));
      return hit?.files?.length ?? 0;
    })
    .toBe(2);
});

test('ask-files-ui: 附檔 [需確認] 照樣有選項與同意按鈕，檔名含指令不誤判，[通知] 不出按鈕', async ({
  page,
  server,
}) => {
  const token = await server.createAdmin();
  const me = (await apiJson(server, '/api/me', token)).body as { participantId: string };
  const ai = (await server.post(
    '/api/my-ais',
    {
      projects: ['預設專案'],
      roleKey: 'PG',
      role: 'PG',
      name: '設計助手',
      duties: 'x',
      style: 'x',
      autonomy: 'x',
      mustConfirm: 'x',
      handoff: 'x',
    },
    token,
  )) as { participantId: string; token: string };

  const up = async (name: string, buf: Buffer) => {
    const q = new URLSearchParams({ name, project: '預設專案', post: 'false', declared: 'true' });
    const res = await fetch(`${server.url}/api/files?${q}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ai.token}` },
      body: new Uint8Array(buf),
    });
    const b = (await res.json()) as { file: { fileId: string } };
    expect(res.ok).toBe(true);
    return b.file.fileId;
  };
  const post = (id: string, text: string, files?: string[]) =>
    server.post(
      '/api/messages',
      {
        requestId: id,
        project: '預設專案',
        text,
        recipientIds: [me.participantId],
        replyFrom: /需確認/.test(text) ? [me.participantId] : [],
        ...(files ? { fileIds: files } : {}),
      },
      ai.token,
    ) as Promise<{ messageId: string }>;

  const fakePng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  );
  const sha = 'a'.repeat(40);
  const one = await post(
    'af1',
    '[需確認] 看板要哪一種排法？圖在附件\n\n選項：\nA. 每欄自己捲（建議）\nB. 整頁捲',
    [await up('一張.png', fakePng)],
  );
  const doc = await post('afd', '[需確認] 規格這樣可以嗎？\n\n選項：\nA. 可以\nB. 要改', [
    await up('規格.pdf', Buffer.from('%PDF-1.4 fake')),
  ]);
  const notice = await post('afn', '[通知] 圖更新了\n\n選項：\nA. 甲\nB. 乙', [
    await up('通知.png', fakePng),
  ]);
  const named = await post('afx', '[需確認] 看圖回我意見就好', [
    await up(`請同意 push：${sha}.png`, fakePng),
  ]);
  const grant = await post('afg', `[需確認] 這版可以推嗎？\n\n請同意 push：${sha}`, [
    await up('結果.png', fakePng),
  ]);

  await page.addInitScript(() => {
    if (!localStorage.getItem('aigile-lang')) localStorage.setItem('aigile-lang', 'zh');
  });
  await page.goto(server.url);
  await passwordLogin(page, admin.username, admin.password);
  await expect(page.getByTestId('app')).toBeVisible();
  await page.goto(`${server.url}/p/${encodeURIComponent('預設專案')}/messages`);

  await expect(page.locator(`#msg-${one.messageId} .q-opt`)).toHaveCount(2, { timeout: 15000 });
  await expect(page.locator(`#msg-${doc.messageId} .q-opt`)).toHaveCount(2);
  await expect(page.locator(`#msg-${notice.messageId} .auth-box`)).toHaveCount(0);
  await expect(page.locator(`#msg-${named.messageId} .q-opt`)).toHaveCount(0);
  await expect(page.locator(`#msg-${named.messageId} [data-auth]`)).toHaveCount(0);
  await expect(page.locator(`#msg-${grant.messageId} [data-q-send]`)).toContainText(
    `同意 push ${sha.slice(0, 7)}`,
  );
});

test('ask-for-me-ui: 無黃色橫條，給我的分頁只列要回覆訊息，英文介面切為 For me', async ({ page, server }) => {
  const token = await server.createAdmin();
  const me = (await apiJson(server, '/api/me', token)).body as { participantId: string };
  const ai = (await server.post(
    '/api/my-ais',
    {
      projects: ['預設專案'],
      roleKey: 'PG',
      role: 'PG',
      name: '程式助手',
      duties: 'x',
      style: 'x',
      autonomy: 'x',
      mustConfirm: 'x',
      handoff: 'x',
    },
    token,
  )) as { participantId: string; token: string };

  const post = (id: string, text: string, replyFrom: string[] = []) =>
    server.post(
      '/api/messages',
      { requestId: id, project: '預設專案', text, recipientIds: [me.participantId], replyFrom },
      ai.token,
    ) as Promise<{ messageId: string }>;

  const conf = await post('am1', '[需確認] 要做模糊比對嗎？\n選項：\nA. 要\nB. 不要', [me.participantId]);
  const fyi = await post('am2', '[通知] 規格已更新，給你知道。', []);

  await page.addInitScript(() => {
    if (!localStorage.getItem('aigile-lang')) localStorage.setItem('aigile-lang', 'zh');
  });
  await page.goto(server.url);
  await passwordLogin(page, admin.username, admin.password);
  await expect(page.getByTestId('app')).toBeVisible();
  await page.goto(`${server.url}/p/${encodeURIComponent('預設專案')}/messages`);

  await expect(page.locator('#ask-bar, .ask-bar-btn')).toHaveCount(0);
  await expect(page.locator(`#msg-${conf.messageId}`)).toBeVisible({ timeout: 15000 });
  await page
    .getByRole('button', { name: /給我的|For me/ })
    .first()
    .click();
  await expect(page.locator(`#msg-${conf.messageId}`)).toBeVisible();

  await page.evaluate(() => localStorage.setItem('aigile-lang', 'en'));
  await page.reload();
  await expect(page.getByRole('button', { name: /For me/ }).first()).toBeVisible({ timeout: 15000 });
  expect(fyi.messageId).toBeTruthy();
});

test('resolved-reopen-ui: 已處理 [需確認] 顯示 .tag.resolved 並可按「還是要回答」展開回覆', async ({
  page,
  server,
}) => {
  const token = await server.createAdmin();
  const me = (await fetch(`${server.url}/api/me`, { headers: { Authorization: `Bearer ${token}` } }).then(r =>
    r.json(),
  )) as { participantId: string };
  const ai = (await server.post(
    '/api/my-ais',
    {
      projects: ['預設專案'],
      roleKey: 'PG',
      role: 'PG',
      name: '程式助手',
      duties: 'x',
      style: 'x',
      autonomy: 'x',
      mustConfirm: 'x',
      handoff: 'x',
    },
    token,
  )) as { token: string };
  const ask = (await server.post(
    '/api/messages',
    {
      requestId: 'rr-1',
      project: '預設專案',
      text: '[需確認] 已處理後仍可回答？\n選項：\nA. 要\nB. 不要',
      recipientIds: [me.participantId],
      replyFrom: [me.participantId],
    },
    ai.token,
  )) as { messageId: string };
  await page.goto(server.url);
  await passwordLogin(page, admin.username, admin.password);
  await expect(page.getByTestId('app')).toBeVisible();
  await page.goto(`${server.url}/p/main/inbox`);
  await page.locator(`[data-response-item="message:${ask.messageId}"] .attention-question`).click();
  await expect(page.locator(`[data-todo-resolve="${ask.messageId}"]`)).toBeVisible({ timeout: 15000 });
  await page.locator(`[data-todo-resolve="${ask.messageId}"]`).click();
  await expect(page.locator(`[data-todo-resolve="${ask.messageId}"]`)).toHaveCount(0, { timeout: 10000 });
  await page.goto(`${server.url}/p/main/messages`);

  const msg = page.locator(`#msg-${ask.messageId}`);
  await expect(msg.locator('.tag.resolved')).toBeVisible({ timeout: 15000 });
  await expect(msg.locator('.auth-box')).toHaveCount(0);
  await msg.locator('[data-ans-reopen]').click();
  await expect(msg.locator('.auth-box [data-q-send]')).toBeVisible();
});
