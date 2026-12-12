// 卡片抽屜進階回歸測試（從 scripts/card-modal-ui-test.js、card-timeline-messages-ui-test.js 轉入）
import { expect, type Page } from '@playwright/test';
import { call, openApp, requestId, setup } from './board-helpers';
import { test, type Server } from './server';

async function joinMember(server: Server, name: string, role: string) {
  const res = await fetch(`${server.url}/api/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, role }),
  });
  const body = (await res.json()) as { token: string; participant: { participantId: string; name: string } };
  expect(res.status).toBe(201);
  return body;
}

async function tokenLogin(page: Page, server: Server, token: string, path = '/') {
  await page.goto(`${server.url}/login`);
  await page.evaluate(t => localStorage.setItem('aigile-switch-token', t), token);
  await page.goto(`${server.url}${path}`);
  await expect(page.locator('#app')).toBeVisible({ timeout: 15000 });
}

test('card-timeline-messages-ui: 超過 20 則關聯訊息的分批載入、重試與切換卡片清空', async ({
  page,
  server,
}) => {
  const { token } = await setup(server);
  const card = await call<{ cardId: string }>(server, token, '/api/cards', 'POST', {
    title: '關聯超過二十則的卡',
    project: '預設專案',
    requestId: 'timeline-primary',
  });
  const other = await call<{ cardId: string }>(server, token, '/api/cards', 'POST', {
    title: '另一張卡',
    project: '預設專案',
    requestId: 'timeline-other',
  });

  const ids: string[] = [];
  for (let i = 0; i < 27; i++) {
    const msg = await call<{ messageId: string }>(server, token, '/api/messages', 'POST', {
      project: '預設專案',
      cardId: card.cardId,
      requestId: `timeline-${i}`,
      text: `Timeline fixture ${String(i).padStart(2, '0')}`,
    });
    ids.push(msg.messageId);
  }
  const first = ids[0]!;
  const last = ids[ids.length - 1]!;

  let firstAttempt = 0;
  await page.route('**/api/messages**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/messages' && route.request().method() === 'GET') {
      const resp = await route.fetch();
      const body = (await resp.json()) as { items?: Array<{ messageId: string }> };
      if (Array.isArray(body.items)) {
        body.items = body.items.filter(item => !ids.includes(item.messageId));
      }
      await route.fulfill({
        status: resp.status(),
        contentType: 'application/json',
        body: JSON.stringify(body),
      });
      return;
    }
    const id = url.pathname.slice('/api/messages/'.length);
    if (url.pathname.startsWith('/api/messages/') && ids.includes(id)) {
      if (id === first) {
        firstAttempt += 1;
        if (firstAttempt === 1) {
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: { code: 'TEMPORARY', message: 'fixture error' } }),
          });
          return;
        }
      }
      if (id === last) {
        await route.fulfill({
          status: 404,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 'NOT_FOUND', message: 'fixture unavailable' } }),
        });
        return;
      }
    }
    await route.continue();
  });

  await openApp(page, server, '/p/main/work');
  await page.locator(`[data-card="${card.cardId}"]:visible`).first().click();
  await expect(page.locator('#card-drawer .timeline')).toBeVisible({ timeout: 10000 });

  const fullBtn = page.locator('#card-drawer [data-act="log-all"]');
  if ((await fullBtn.count()) > 0) {
    await fullBtn.click();
  }

  await expect(page.locator('#card-drawer .timeline')).toContainText('Timeline fixture 25', {
    timeout: 15000,
  });
  await expect(page.locator('#card-drawer .timeline')).toContainText(/訊息載入失敗/);
  await expect(page.locator('#card-drawer .timeline')).toContainText(/訊息已刪除或無法查看/);

  await page.locator(`#card-drawer [data-tl-retry="${first}"]`).click();
  await expect(page.locator('#card-drawer .timeline')).toContainText('Timeline fixture 00', {
    timeout: 10000,
  });

  await page.locator('#card-drawer [data-close-drawer]').click();
  await page.locator(`[data-card="${other.cardId}"]:visible`).first().click();
  await expect(page.locator('#drawer-title')).toContainText('另一張卡', { timeout: 8000 });
  await expect(page.locator('#card-drawer .timeline')).not.toContainText('Timeline fixture');
});

test('card-modal-ui: 置中大彈窗排版、7 碼 SHA 複製、Esc 關閉與 375 手機版', async ({ page, server }) => {
  const human = await joinMember(server, '林小安', 'PO');
  const pg = await call<{ participantId: string; token: string }>(
    server,
    human.token,
    '/api/my-ais',
    'POST',
    {
      projects: ['預設專案'],
      roleKey: 'PG',
      role: '程式開發',
      name: '示範開發',
      duties: 't',
      style: 't',
      autonomy: 't',
      mustConfirm: 't',
      handoff: 't',
    },
  );
  const step = {
    dependsOn: [],
    skipWhen: 'never',
    approval: { required: false, count: 1, allowAuthor: false, eligibleIds: [] },
    assignee: { kind: 'role', id: 'PG' },
  };
  await call(server, human.token, `/api/projects/${encodeURIComponent('預設專案')}/workflow`, 'PUT', {
    mode: 'configured',
    baseRevision: 0,
    repositories: [],
    flows: [
      {
        id: 'main',
        name: '交付',
        cardTypes: ['工作'],
        isDefault: true,
        emergency: false,
        steps: [
          { ...step, id: 'dev', name: '開發', action: 'develop', completion: 'manual' },
          {
            ...step,
            id: 'check',
            name: '審查',
            action: 'custom',
            completion: 'reviewPassed',
            dependsOn: ['dev'],
          },
        ],
      },
    ],
  });

  const SHA = '3f9c2a7' + 'b'.repeat(33);
  const SHA2 = 'c0ffee1' + 'd'.repeat(33);
  const LONG = 'docs/' + 'very-long-path-without-spaces-'.repeat(8) + 'end.md';
  const card = await call<{ cardId: string }>(server, pg.token, '/api/cards', 'POST', {
    project: '預設專案',
    title: '示範：登入頁在手機上按鈕被擋住',
    reason: `長路徑 ${LONG} 也要換行`,
    criteria: '手機 375 登入鈕整顆看得到\n電腦 1280 不變',
    ownerId: pg.participantId,
    requestId: requestId(),
  });
  await call(server, pg.token, `/api/cards/${card.cardId}/review-request`, 'POST', {
    version: SHA2,
    note: '請審',
    tests: [{ name: 'ui', passed: true }],
    reviewerId: human.participant.participantId,
  });
  await call(server, pg.token, `/api/cards/${card.cardId}/handover`, 'POST', {
    toId: human.participant.participantId,
    progress: `第二輪修好，審查通過。demo/201 ${SHA}`,
    nextStep: '請驗收',
  });

  await page.setViewportSize({ width: 1280, height: 850 });
  await tokenLogin(page, server, human.token, '/p/main/work');
  await page.locator(`[data-card="${card.cardId}"]:visible`).first().click();
  await expect(page.locator('#card-drawer .dside')).toBeVisible({ timeout: 10000 });

  const dBox = await page.locator('#card-drawer .drawer').boundingBox();
  expect(dBox).toBeTruthy();
  expect(Math.round(dBox!.width)).toBe(1120);
  expect(Math.round(dBox!.height)).toBe(850 - 64);

  const sideBox = await page.locator('#card-drawer .drawer-side').boundingBox();
  const mainBox = await page.locator('#card-drawer .drawer-main').boundingBox();
  expect(Math.round(sideBox!.width)).toBe(280);
  expect(sideBox!.x).toBeGreaterThan(mainBox!.x);

  const sideText = await page.locator('#card-drawer .dside').innerText();
  for (const k of ['狀態', '負責', '專案', '版本']) {
    expect(sideText).toContain(k);
  }
  expect(sideText).toContain('林小安');
  expect(sideText).toContain('c0ffee1');
  expect(sideText).not.toContain(SHA2);

  await expect(page.locator('#card-drawer [data-copy-sha]').first()).toBeVisible();
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (t: string) => {
          (window as unknown as { __copied: string }).__copied = t;
        },
      },
      configurable: true,
    });
  });
  await page.locator('#card-drawer .drawer-body [data-copy-sha]').first().click();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __copied?: string }).__copied))
    .toBe(SHA);

  expect(await page.evaluate(() => location.hash)).toBe(`#card/${card.cardId}`);
  await page.reload();
  await expect(page.locator('#card-drawer .dside')).toBeVisible({ timeout: 15000 });
  await expect(page.locator('#drawer-title')).toContainText('登入頁在手機上按鈕被擋住');

  await page.locator('#card-drawer .modal-x').focus();
  await page.keyboard.press('Escape');
  await expect(page.locator('#card-drawer')).toHaveCount(0);
  expect(await page.evaluate(() => location.hash)).toBe('');

  // 375 mobile
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`${server.url}/p/main/work`);
  await page.locator(`[data-card="${card.cardId}"]:visible`).first().click();
  await expect(page.locator('#card-drawer .drawer')).toBeVisible({ timeout: 10000 });
  const mBox = await page.locator('#card-drawer .drawer').boundingBox();
  expect([
    Math.round(mBox!.x),
    Math.round(mBox!.y),
    Math.round(mBox!.width),
    Math.round(mBox!.height),
  ]).toEqual([0, 0, 375, 812]);
  await page.locator('#card-drawer [data-side-toggle]').click();
  await expect(page.locator('#card-drawer .drawer-side')).toBeVisible();
});

test('report-open-ui: 收件匣等你驗收與卡片詳情皆可打開 AI 的 [完成] 回報（375px）', async ({
  page,
  server,
}) => {
  const boss = await joinMember(server, '林志明', 'PO');
  const ai = await call<{ participantId: string; token: string }>(server, boss.token, '/api/my-ais', 'POST', {
    projects: ['預設專案'],
    roleKey: 'UX',
    role: 'UX',
    name: 'UX一號',
    duties: 'x',
    style: 'x',
    autonomy: 'x',
    mustConfirm: 'x',
    handoff: 'x',
  });
  const card = await call<{ cardId: string; version: number }>(server, ai.token, '/api/cards', 'POST', {
    title: 'UX 草案',
    type: '工作',
    project: '預設專案',
    ownerId: ai.participantId,
    requestId: 'ro-card',
  });
  await call(server, ai.token, `/api/cards/${card.cardId}`, 'PATCH', {
    status: '待確認',
    waitForId: boss.participant.participantId,
    version: card.version,
  });

  await page.setViewportSize({ width: 375, height: 800 });
  await tokenLogin(page, server, boss.token, '/p/main/inbox');
  const row = page.locator(`[data-response-item="verification:${card.cardId}"]`);
  await expect(row).toBeVisible({ timeout: 15000 });
  await row.locator('.attention-question').click();
  await expect(row.locator('.ver-noreport')).toHaveText('AI 還沒交回報');
  await expect(row.locator('[data-ver-report]')).toHaveCount(0);

  const done = await call<{ messageId: string }>(server, ai.token, '/api/messages', 'POST', {
    project: '預設專案',
    requestId: 'ro-done',
    text: '[完成] 草案用文字交棒\n\n主流程：登入→收件匣→卡片',
    cardId: card.cardId,
    recipientIds: [boss.participant.participantId],
    replyFrom: [],
  });
  const cur = await call<{ version: number }>(server, ai.token, `/api/cards/${card.cardId}`, 'GET');
  await call(server, ai.token, `/api/cards/${card.cardId}`, 'PATCH', {
    next: '請驗收',
    version: cur.version,
  });

  await page.reload();
  await row.locator('.attention-question').click();
  await expect(row.locator('[data-ver-report]')).toBeVisible({ timeout: 15000 });
  await expect(row.locator('[data-ver-report]')).toHaveAttribute('data-ver-report', done.messageId);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
  expect(overflow).toBe(false);

  await row.locator('[data-ver-report]').click();
  await expect(page.locator(`#msg-${done.messageId}`)).toBeVisible({ timeout: 15000 });

  await page.goto(`${server.url}/p/main/inbox`);
  await expect(row).toBeVisible({ timeout: 15000 });
  await row.locator('.attention-source').click();
  await expect(page.locator('#card-drawer [data-ver-report]')).toBeVisible({ timeout: 15000 });
  await expect(page.locator('#card-drawer [data-ver-report]')).toHaveText('看回報');
});

test('drawer-typing-bg-refresh-ui: 抽屜輸入中背景更新保留草稿、過時交接中止與慢送出不重複送出', async ({
  page,
  server,
}) => {
  test.slow();
  const boss = await joinMember(server, '林志明', 'PO');
  const mate = await joinMember(server, '陳大文', 'PG');
  const mate2 = await joinMember(server, '張小美', 'PG');
  for (const p of [mate, mate2]) {
    await call(server, boss.token, `/api/participants/${p.participant.participantId}/projects`, 'PUT', {
      projects: ['預設專案'],
    });
  }
  const c1 = await call<{ cardId: string; version: number }>(server, boss.token, '/api/cards', 'POST', {
    project: '預設專案',
    title: '背景更新草稿保護',
    ownerId: mate.participant.participantId,
    status: '進行中',
    requestId: requestId('bg-refresh'),
  });

  await tokenLogin(page, server, boss.token, '/p/main/work');
  await page.locator(`[data-card="${c1.cardId}"]`).first().click();
  await expect(page.locator('#card-drawer .dcompose')).toBeVisible({ timeout: 10000 });
  const dOpen = page.locator('#card-drawer .dcompose-open');
  if ((await dOpen.count()) > 0 && !(await page.locator('#card-drawer [data-cmode]').count())) {
    await dOpen.click();
  }

  const replySel = `#card-drawer [data-inl-text="k:${c1.cardId}"]`;
  await expect(page.locator(replySel)).toBeVisible({ timeout: 15000 });
  await page.locator(replySel).fill('麻煩 @');

  const p2 = await call<{ version: number }>(server, mate.token, `/api/cards/${c1.cardId}`, 'PATCH', {
    ownerId: boss.participant.participantId,
    version: c1.version,
  });
  await expect(page.locator('#card-drawer .dside')).toContainText('林志明', { timeout: 15000 });
  await page.locator(replySel).blur();
  await expect(page.locator('#card-drawer .dcompose [data-inl-to], #card-drawer .inl-to')).toContainText(
    '你是負責人',
    { timeout: 15000 },
  );
  expect(await page.locator(replySel).inputValue()).toBe('麻煩 @');

  // 交接分頁：背景改負責人後，送出應中止並保留草稿
  await page.locator('#card-drawer [data-cmode="handover"]').click();
  const hoSel = `#card-drawer [data-cdraft="h:${c1.cardId}"]`;
  await expect(page.locator(hoSel)).toBeVisible({ timeout: 15000 });
  await page.locator(hoSel).fill('做到一半請接手');
  const p3 = await call<{ version: number }>(server, mate.token, `/api/cards/${c1.cardId}`, 'PATCH', {
    ownerId: mate.participant.participantId,
    version: p2.version,
  });
  await expect(page.locator('#card-drawer .dside')).toContainText('陳大文', { timeout: 15000 });
  await page.locator('#card-drawer [data-act="ho-go"]').click();
  await expect(page.locator('#card-drawer #cmp-err')).not.toHaveText('', { timeout: 15000 });
  expect(await page.locator(hoSel).inputValue()).toBe('做到一半請接手');
  const srvCard = await call<{ owner?: { participantId?: string } }>(
    server,
    boss.token,
    `/api/cards/${c1.cardId}`,
    'GET',
  );
  expect(srvCard.owner?.participantId).toBe(mate.participant.participantId);

  // 慢速送出（> 180ms）不可重複送出
  await page.locator('#card-drawer [data-cmode="reply"]').click();
  await expect(page.locator(replySel)).toBeVisible({ timeout: 15000 });
  await page.locator(replySel).fill('準備送出的回覆');
  await call(server, mate.token, `/api/cards/${c1.cardId}`, 'PATCH', {
    title: '慢送出期間標題',
    version: p3.version,
  });
  await expect(page.locator('#drawer-title')).toHaveText('慢送出期間標題', { timeout: 15000 });

  await page.evaluate(() => {
    const win = window as unknown as { __msgPosts?: number };
    win.__msgPosts = 0;
    const origFetch = window.fetch.bind(window);
    window.fetch = async (url, init) => {
      if (String(url).includes('/api/messages') && init?.method === 'POST') {
        win.__msgPosts = (win.__msgPosts || 0) + 1;
        await new Promise(r => setTimeout(r, 1200));
      }
      return origFetch(url, init);
    };
  });
  await page.locator('#card-drawer [data-inl-act="send"]').click();
  await expect(page.locator('#card-drawer [data-inl-act="send"]')).toBeDisabled({ timeout: 5000 });
  await expect(page.locator('#card-drawer [data-inl-act="send"]')).toHaveText('送出中…', { timeout: 5000 });
  await expect(page.locator(replySel)).toHaveValue('', { timeout: 8000 });
  expect(await page.evaluate(() => (window as unknown as { __msgPosts?: number }).__msgPosts)).toBe(1);
});
