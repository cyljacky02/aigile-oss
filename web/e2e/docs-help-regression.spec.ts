import { expect, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { react, test, type Server } from './server';

async function tokenLogin(page: Page, server: Server, token: string, path = '/') {
  await page.goto(`${server.url}/login`);
  await page.evaluate(t => localStorage.setItem('aigile-switch-token', t), token);
  await page.goto(`${server.url}${path}`);
  await expect(page.locator('#app, [data-testid="app"]')).toBeVisible({ timeout: 15000 });
}

async function apiJson(server: Server, token: string, path: string, method = 'GET', body?: unknown) {
  const res = await fetch(`${server.url}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, body: json as Record<string, unknown> };
}

async function joinMember(server: Server, name: string, role: string) {
  const res = await apiJson(server, '', '/api/join', 'POST', { name, role });
  expect(res.status).toBe(201);
  return res.body as {
    token: string;
    participant: { participantId: string; name: string };
  };
}

async function uploadDoc(
  server: Server,
  token: string,
  name: string,
  content: string | Uint8Array,
  opts?: { kb?: boolean },
) {
  const q = new URLSearchParams({
    name,
    declared: 'true',
    ...(opts?.kb ? { kb: '1' } : {}),
  });
  const res = await fetch(`${server.url}/api/projects/${encodeURIComponent('預設專案')}/docs?${q}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: typeof content === 'string' ? content : Buffer.from(content),
  });
  const body = (await res.json()) as { doc: { docId: string } };
  expect(res.status).toBeLessThan(300);
  return body.doc.docId;
}

test('kb-empty-ui: 知識庫空狀態、權限與搜尋框', async ({ page, server }) => {
  const liu = await joinMember(server, '林志明', 'PO');
  const chen = await joinMember(server, '陳大文', 'PG');
  await apiJson(server, liu.token, `/api/participants/${chen.participant.participantId}/projects`, 'PUT', {
    projects: ['預設專案'],
  });

  await tokenLogin(page, server, chen.token, '/p/main/files');
  const kbTab = page.locator('[data-tb-files-tab="kb"]:visible, [data-files-tab="kb"]:visible').first();
  await expect(kbTab).toBeVisible({ timeout: 15000 });
  await kbTab.click();
  await expect(page.locator('#kb-q')).toBeVisible({ timeout: 8000 });
  const tabTexts = await page.locator('[data-files-tab]').allTextContents();
  expect(tabTexts).toEqual(['📚 知識庫', '專案文件', '訊息附件']);
  await expect(page.locator('#files-list .warn-box')).toContainText('請勿上傳客戶個資');

  await tokenLogin(page, server, liu.token);
  await page.goto(`${server.url}/p/main/files`);
  await page.locator('[data-tb-files-tab="kb"]:visible, [data-files-tab="kb"]:visible').first().click();
  await expect(page.locator('#kb-input')).toBeAttached({ timeout: 8000 });
});

test('kb-ui: 知識庫文件狀態、原文搜尋、閱讀段落與機密過濾', async ({ page, server }) => {
  const liu = await joinMember(server, '林志明', 'PO');
  const chen = await joinMember(server, '陳大文', 'PG');
  await apiJson(server, liu.token, `/api/participants/${chen.participant.participantId}/projects`, 'PUT', {
    projects: ['預設專案'],
  });

  const long = '依勞動基準法規定辦理，未休完之日數得遞延至次年度。'.repeat(30);
  await uploadDoc(
    server,
    liu.token,
    '雲杉員工手冊.md',
    `# 第三章 休假\n## 3.1 特別休假\n到職滿一年者，給予特別休假 7 日；滿三年者 14 日。${long}\n\n# 第七章 遠距工作\n遠距工作每週最多 2 日。Remote work requires manager approval.`,
    { kb: true },
  );
  await uploadDoc(server, liu.token, '部署筆記.txt', '-----BEGIN RSA PRIVATE KEY-----\nMIIfake\n', {
    kb: true,
  });

  await expect
    .poll(async () => {
      const r = await apiJson(server, chen.token, `/api/projects/${encodeURIComponent('預設專案')}/docs`);
      const items = (r.body.items || []) as Array<{ kb: { status: string } }>;
      return items.length >= 2 && items.every(x => x.kb.status !== 'pending');
    })
    .toBe(true);

  await tokenLogin(page, server, chen.token);
  for (const [w, h] of [
    [1280, 900],
    [375, 812],
  ] as const) {
    await page.setViewportSize({ width: w, height: h });
    await page.goto(`${server.url}/p/main/files`);
    await page.locator('[data-tb-files-tab="kb"]:visible, [data-files-tab="kb"]:visible').first().click();
    await expect(page.locator('.kb-doc-row').first()).toBeVisible({
      timeout: 8000,
    });
    await expect(page.locator('.kb-h').first()).toContainText('知識庫文件（2 份）');
    await expect(page.locator('#files-list')).toContainText('只能搜原文 · 還沒指定整理 AI');
    await expect(page.locator('#files-list')).toContainText('含密碼或金鑰，不抽字也不整理');

    await page.locator('#kb-q').fill('特別休假');
    await page.locator('#kb-q').press('Enter');
    await expect(page.locator('.kb-row').first()).toBeVisible({ timeout: 8000 });
    await expect(page.locator('.kb-h').first()).toContainText('文件原文 1');
    await expect(page.locator('.kb-row mark').first()).toHaveText('特別休假');

    await page.locator('.kb-row').first().click();
    await expect(page.locator('.kb-text')).toBeVisible({ timeout: 8000 });
    await expect(page.locator('.kb-back')).toHaveText('‹ 回搜尋結果「特別休假」');
    await expect(page.locator('.kb-text')).toContainText('給予特別休假 7 日');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(
      true,
    );

    await page.locator('.kb-back').click();
    await expect(page.locator('.kb-row').first()).toBeVisible({ timeout: 8000 });
    await expect(page.locator('#kb-q')).toHaveValue('特別休假');

    await page.locator('#kb-q').fill('remote WORK');
    await page.locator('#kb-q').press('Enter');
    await expect(page.locator('.kb-row').first()).toBeVisible({ timeout: 8000 });
  }
});

test('kb-pages-ui: 指定整理 AI、知識頁目錄與搜尋排序', async ({ page, server }) => {
  const liu = await joinMember(server, '林志明', 'PO');
  const lead = await joinMember(server, '林小安', 'SM');
  const chen = await joinMember(server, '陳大文', 'PG');
  for (const p of [lead, chen]) {
    await apiJson(server, liu.token, `/api/participants/${p.participant.participantId}/projects`, 'PUT', {
      projects: ['預設專案'],
    });
  }
  await apiJson(server, liu.token, '/api/members/matrix', 'PUT', {
    changes: [{ id: lead.participant.participantId, leaderOf: ['預設專案'] }],
  });
  const aiRes = await apiJson(server, liu.token, '/api/my-ais', 'POST', {
    projects: ['預設專案'],
    roleKey: 'PO',
    role: '產品負責',
    name: '整理助手',
    duties: 'x',
    style: 'x',
    autonomy: 'x',
    mustConfirm: 'x',
    handoff: 'x',
  });
  expect(aiRes.status).toBe(201);
  const aiId = String(aiRes.body.participantId);
  const aiToken = String(aiRes.body.token);

  // Leader picks knowledge AI in project settings
  await tokenLogin(page, server, lead.token, '/p/main/settings/knowledge');
  await expect(page.locator(`.kb-ai-opt input[value="${aiId}"]`)).toBeVisible({
    timeout: 8000,
  });
  await page.locator(`.kb-ai-opt input[value="${aiId}"]`).check();
  await page.locator('[data-settings-save]').click();
  await expect(page.locator('#toast')).toContainText('知識庫整理 AI：整理助手');

  const hb = await uploadDoc(server, lead.token, '雲杉員工手冊.md', '# 遠距\n每週最多 2 日。', { kb: true });
  const notice = await uploadDoc(
    server,
    lead.token,
    '2025 年度公告.md',
    '# 公告二\n自 2025 年 3 月起遠距每週 3 日。',
    { kb: true },
  );

  // AI writes a topic page via MCP
  await apiJson(server, aiToken, '/api/mcp', 'POST', {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'aigile_kb_write',
      arguments: {
        project: '預設專案',
        kind: 'topic',
        title: '遠距工作規定',
        summary: '每週可遠距天數。',
        sources: [hb, notice],
        body: '## 重點\n- 每週可遠距 **3 日**。〔2025 年度公告.md › 公告二〕\n## 常見問法\nWFH、在家工作',
      },
    },
  });

  await tokenLogin(page, server, chen.token);
  await page.goto(`${server.url}/p/main/files`);
  await page.locator('[data-tb-files-tab="kb"]:visible, [data-files-tab="kb"]:visible').first().click();
  await expect(page.locator('[data-kb-page]').first()).toBeVisible({
    timeout: 8000,
  });
  await expect(page.locator('#files-list')).toContainText('遠距工作規定');

  await page.locator('#kb-q').fill('WFH');
  await page.locator('#kb-q').press('Enter');
  await expect(page.locator('.kb-row').first()).toBeVisible({ timeout: 8000 });
  await expect(page.locator('.kb-h').first()).toContainText('知識頁');
  await expect(page.locator('.kb-row mark').first()).toHaveText('WFH');
  const snip = await page.locator('.kb-row .kb-snip').first().innerText();
  expect(snip).not.toMatch(/##|\*\*|〔/);

  await page.locator('[data-kb-page], .kb-row').first().click();
  await expect(page.locator('.kb-page-body')).toBeVisible({ timeout: 8000 });
  await expect(page.locator('.kb-meta')).toContainText('AI 整理，以原始文件為準');
});

test('kb-no-curate-ui: 只抽字不整理、改成不整理確認框與加入知識庫', async ({ page, server }) => {
  const liu = await joinMember(server, '林志明', 'PO');
  const aiRes = await apiJson(server, liu.token, '/api/my-ais', 'POST', {
    projects: ['預設專案'],
    roleKey: 'PO',
    role: '產品負責',
    name: '整理助手',
    duties: 'x',
    style: 'x',
    autonomy: 'x',
    mustConfirm: 'x',
    handoff: 'x',
  });
  expect(aiRes.status).toBe(201);
  const aiId = String(aiRes.body.participantId);
  const aiToken = String(aiRes.body.token);
  await apiJson(server, liu.token, `/api/projects/${encodeURIComponent('預設專案')}/kb/settings`, 'PUT', {
    aiId,
  });

  const hb = await uploadDoc(server, liu.token, '員工手冊-2026版.md', '# 休假\n到職滿一年給 7 日。', {
    kb: true,
  });
  await uploadDoc(server, liu.token, '會議紀錄-1121.md', '# 週會\n下週三上線。');

  const docsRes = await apiJson(server, liu.token, `/api/projects/${encodeURIComponent('預設專案')}/docs`);
  const hbDoc = (
    docsRes.body.items as Array<{
      name: string;
      kb: { cardId?: string };
    }>
  ).find(d => d.name === '員工手冊-2026版.md');

  await apiJson(server, aiToken, '/api/mcp', 'POST', {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'aigile_kb_write',
      arguments: {
        project: '預設專案',
        kind: 'source',
        title: '員工手冊',
        summary: '休假',
        sources: [hb],
        ...(hbDoc?.kb?.cardId ? { cardId: hbDoc.kb.cardId } : {}),
        body: '## 重點\n- 特別休假 7 日。',
      },
    },
  });

  await tokenLogin(page, server, liu.token);
  await page.goto(`${server.url}/p/main/files`);
  await page.locator('[data-tb-files-tab="kb"]:visible, [data-files-tab="kb"]:visible').first().click();
  await expect(page.locator('#kb-input')).toBeAttached({ timeout: 8000 });

  await page.locator('#kb-input').setInputFiles({
    name: '報價單範本.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from('# 報價\n單價含稅 1,200 元。'),
  });
  const curateBox = page.locator('.modal [data-kb-curate-box]');
  await expect(curateBox).toBeVisible({ timeout: 5000 });
  await expect(curateBox).toBeChecked();
  await curateBox.uncheck();
  await page.locator('#up-go').click();

  await expect(page.locator('#files-list')).toContainText('報價單範本.md', {
    timeout: 10000,
  });
  await expect(page.locator('#files-list')).toContainText('只搜原文，不整理');

  await page.reload();
  await page.locator('[data-tb-files-tab="kb"]:visible, [data-files-tab="kb"]:visible').first().click();
  await expect(page.locator('.kb-doc-row').first()).toBeVisible({
    timeout: 8000,
  });

  const hbRow = page.locator('.kb-doc-row').filter({ hasText: '員工手冊-2026版.md' });
  await hbRow.locator('[data-kb-more]').click();
  await hbRow.locator('[data-kb-act="stop"]').click();
  await expect(page.locator('.confirm-root .confirm-msg')).toContainText('員工手冊-2026版.md', {
    timeout: 5000,
  });
  await page.locator('.confirm-root [data-ok]').click();
  await expect(page.locator('#toast')).toContainText('已改成不整理，知識頁保留。');

  // Add from project docs tab without curate
  await page.locator('[data-tb-files-tab="docs"]:visible, [data-files-tab="docs"]:visible').first().click();
  const docRow = page.locator('.doc-row').filter({ hasText: '會議紀錄-1121.md' });
  await expect(docRow).toBeVisible({ timeout: 8000 });
  await docRow.locator('[data-kb-pick]').check();
  await page.locator('[data-kb-add]').click();
  const modalBox = page.locator('.confirm-root [data-kb-curate-box]');
  await expect(modalBox).toBeVisible({ timeout: 5000 });
  await modalBox.uncheck();
  await page.locator('.confirm-root [data-ok]').click();
  await expect(page.locator('#toast')).toContainText('已加入知識庫，只抽字、不整理。');
});

test('message-docs-ui: 訊息引用專案文件縮圖、燈箱與刪除提示', async ({ page, server }, testInfo) => {
  const liu = await joinMember(server, '林志明', 'PO');
  const pngBuf = Buffer.from(
    await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = 360;
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = '#e8efff';
      ctx.fillRect(0, 0, 640, 360);
      ctx.fillStyle = '#1948a5';
      ctx.font = 'bold 42px sans-serif';
      ctx.fillText('Sample design', 50, 100);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(50, 140, 540, 150);
      ctx.fillStyle = '#1f2937';
      ctx.font = '24px sans-serif';
      ctx.fillText('Original image preview', 80, 220);
      return canvas.toDataURL('image/png').split(',')[1]!;
    }),
    'base64',
  );
  const id1 = await uploadDoc(server, liu.token, '搜尋頁-1280.png', pngBuf);
  const id2 = await uploadDoc(server, liu.token, '搜尋頁-375.png', pngBuf);
  const id3 = await uploadDoc(server, liu.token, '驗收清單.md', '# 驗收清單\n- 縮圖');

  const m1 = await apiJson(server, liu.token, '/api/messages', 'POST', {
    project: '預設專案',
    requestId: 'md-1',
    text: '[通知] 搜尋頁的 1280 截圖。',
    docIds: [id1],
  });
  const m2 = await apiJson(server, liu.token, '/api/messages', 'POST', {
    project: '預設專案',
    requestId: 'md-2',
    text: '[通知] 1280 和 375 各一張，另附驗收清單。',
    docIds: [id2, id3],
  });
  expect(m1.status).toBe(201);
  expect(m2.status).toBe(201);
  const msgId1 = String(m1.body.messageId);
  const msgId2 = String(m2.body.messageId);

  await tokenLogin(page, server, liu.token);
  await page.goto(`${server.url}/p/main/messages`);
  await expect(page.locator(`#msg-${msgId1} .msg-docs .fgrid`)).toBeVisible({
    timeout: 15000,
  });
  await expect(page.locator(`#msg-${msgId1} .msg-docs .fgrid`)).toHaveClass(/fg-1/);
  await expect(page.locator(`#msg-${msgId2} .doc-ref`)).toContainText('驗收清單.md');
  // 縮圖要真的載入（帶登入取圖），不能是破圖
  await expect
    .poll(
      () =>
        page
          .locator(`#msg-${msgId1} .fgrid img`)
          .evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0),
      { timeout: 10000 },
    )
    .toBe(true);

  if (react) {
    const link = page.locator(`#msg-${msgId1} .fgrid a`).first();
    await expect(link).toHaveAttribute('rel', /noopener/);
    const [popup] = await Promise.all([page.waitForEvent('popup'), link.click()]);
    await popup.waitForLoadState();
    expect(popup.url()).toMatch(/^blob:/);
    expect(await popup.evaluate(() => document.contentType)).toBe('image/png');
    await popup.screenshot({ path: testInfo.outputPath('new-image-tab.png') });
    await popup.close();
    await page.goto(`${server.url}/p/main/files`);
    await page.locator('[data-tb-files-tab="docs"]:visible, [data-files-tab="docs"]:visible').first().click();
    const docLink = page.getByRole('link', { name: '搜尋頁-1280.png' });
    await expect(docLink).toBeVisible();
    const [docPopup] = await Promise.all([page.waitForEvent('popup'), docLink.click()]);
    await docPopup.waitForLoadState();
    expect(await docPopup.evaluate(() => document.contentType)).toBe('image/png');
    await docPopup.close();
    const checklist = page.locator('.doc-row').filter({ hasText: '驗收清單.md' });
    const [docDownload] = await Promise.all([
      page.waitForEvent('download'),
      checklist.locator('a[download]').click(),
    ]);
    expect(await readFile((await docDownload.path())!, 'utf8')).toBe('# 驗收清單\n- 縮圖');
    await page.goto(`${server.url}/p/main/messages`);
  } else {
    await page.locator(`#msg-${msgId1} [data-dg-open]`).first().click();
    await expect(page.locator('.viewer .vw-img')).toBeVisible({ timeout: 5000 });
    await page.keyboard.press('Escape');
    await expect(page.locator('.viewer')).toHaveCount(0);
  }

  // Delete id1 and verify deleted message notice
  await apiJson(server, liu.token, `/api/projects/${encodeURIComponent('預設專案')}/docs/${id1}`, 'DELETE');
  await page.reload();
  await expect(page.locator(`#msg-${msgId1} .file-card.gone`)).toContainText(
    /文件已從專案文件區刪除|Document deleted from project docs|Removed from the project docs/,
    { timeout: 10000 },
  );
});

test('help-ui: 新手上路、說明目錄、第 2 章與英文介面', async ({ page, server }) => {
  const lin = await joinMember(server, '林志明', 'PO');
  const wang = await joinMember(server, '王小明', 'PG');
  await apiJson(server, lin.token, `/api/participants/${wang.participant.participantId}/projects`, 'PUT', {
    projects: ['預設專案'],
  });

  await tokenLogin(page, server, wang.token);
  await expect(page.locator('#app')).toBeVisible({ timeout: 15000 });
  const ob = page.locator('.ob');
  if (await ob.count()) {
    await expect(ob).toBeVisible({ timeout: 15000 });
    if (await page.locator('.ob.collapsed').count()) {
      await page.locator('.ob-toggle').click();
    }
    await expect(page.locator('.ob-prog')).toHaveText('0/3 完成');
    await expect(page.locator('.ob-item')).toHaveCount(3);
  }

  const helpBtn = page.locator('.topbar .help-btn, a[href="/help"]').first();
  await expect(helpBtn).toBeVisible({ timeout: 10000 });
  await helpBtn.click();
  await expect(page.locator('.help-toc li')).toHaveCount(7, {
    timeout: 10000,
  });
  expect(new URL(page.url()).pathname).toBe('/help');
  await page.locator('[data-help-mode="work"]').click();
  await expect(page.locator('.help-toc li.dim')).toHaveCount(1);
  await page.locator('[data-help-mode="ai"]').click();

  await page.locator('.help-toc a[href="/help/2"]').click();
  await expect(page.locator('.help-ch[data-help-ch="2"]')).toBeVisible({
    timeout: 15000,
  });
  await expect(page.locator('.help-fig figcaption')).toHaveCount(4);

  // Scroll to bottom to trigger walk completion
  await page.locator('.help-pager').scrollIntoViewIfNeeded();
  await page.evaluate(() => {
    window.scrollTo(0, document.body.scrollHeight);
    window.dispatchEvent(new Event('scroll'));
  });
  await expect
    .poll(async () => {
      const me = await apiJson(server, wang.token, '/api/me');
      return (me.body.onboard as { steps?: { walk?: boolean } })?.steps?.walk;
    })
    .toBe(true);

  // English UI
  await page.evaluate(() => localStorage.setItem('aigile-lang', 'en'));
  await page.goto(`${server.url}/help/2`);
  await expect
    .poll(() => page.evaluate(() => document.documentElement.lang), {
      timeout: 15000,
    })
    .toBe('en');
  await expect(page.locator('.help-ch[data-help-ch="2"]')).toBeVisible({
    timeout: 15000,
  });
  await expect(page.locator('.help-fig img').first()).toHaveAttribute('src', /\/help-img\/en\//);
});

test('kb-setup-ui: 空知識庫教學連結、整理 AI 技能狀態警告與第 6 章試試看', async ({ page, server }) => {
  const liu = await joinMember(server, '林志明', 'PO');
  const lead = await joinMember(server, '林小安', 'SM');
  await apiJson(server, liu.token, `/api/participants/${lead.participant.participantId}/projects`, 'PUT', {
    projects: ['預設專案'],
  });
  await apiJson(server, liu.token, '/api/members/matrix', 'PUT', {
    changes: [{ id: lead.participant.participantId, leaderOf: ['預設專案'] }],
  });

  const kbAi = await apiJson(server, liu.token, '/api/my-ais', 'POST', {
    projects: ['預設專案'],
    roleKey: 'PO',
    role: '產品負責',
    name: '整理助手',
    duties: 'x',
    style: 'x',
    autonomy: 'x',
    mustConfirm: 'x',
    handoff: 'x',
  });
  const other = await apiJson(server, liu.token, '/api/my-ais', 'POST', {
    projects: ['預設專案'],
    roleKey: 'PO',
    role: '產品負責',
    name: '另一隻',
    duties: 'x',
    style: 'x',
    autonomy: 'x',
    mustConfirm: 'x',
    handoff: 'x',
  });
  expect(kbAi.status).toBe(201);
  expect(other.status).toBe(201);

  const kbSettings = () =>
    apiJson(server, lead.token, `/api/projects/${encodeURIComponent('預設專案')}/kb/settings`);
  const candidates = (await kbSettings()).body.candidates as Array<{ name: string; kbSkill: string }>;
  expect(Object.fromEntries(candidates.map(c => [c.name, c.kbSkill]))).toEqual({
    整理助手: 'none',
    另一隻: 'none',
  });

  await tokenLogin(page, server, lead.token, '/p/main/files');
  await page.locator('[data-tb-files-tab="kb"]:visible, [data-files-tab="kb"]:visible').first().click();
  await expect(page.locator('.kb-empty')).toBeVisible({ timeout: 8000 });
  await expect(page.locator('.kb-empty a[href="/help/6"]')).toHaveText('第一次用？看教學：知識庫怎麼設定 ›');

  await page.goto(`${server.url}/p/main/settings/knowledge`);
  await expect(page.locator('.kb-ai-opt')).toHaveCount(3, { timeout: 8000 });
  await page.locator('.kb-ai-opt', { hasText: '另一隻' }).locator('input').click();
  await expect(page.locator('.kb-skill-warn')).toContainText('還沒有「知識庫整理」技能');
  await page.locator('[data-settings-save]').click();
  await expect.poll(async () => (await kbSettings()).body.aiId).toBe(String(other.body.participantId));

  await page.goto(`${server.url}/help/6`);
  await expect(page.locator('[data-help-try="kb"]')).toBeVisible({ timeout: 10000 });
  await page.locator('[data-help-try="kb"]').click();
  await expect(
    page.locator('[data-tb-files-tab="kb"]:visible, [data-files-tab="kb"]:visible'),
  ).toHaveAttribute('aria-selected', 'true', {
    timeout: 10000,
  });
});

test('the knowledge base chapter opens the knowledge base even before the projects arrive', async ({
  page,
  server,
}) => {
  const owner = await joinMember(server, '林志明', 'PO');
  await tokenLogin(page, server, owner.token);
  let arrive = () => {};
  const late = new Promise<void>(done => (arrive = done));
  await page.route(
    url => url.pathname === '/api/projects',
    async route => {
      await late;
      await route.continue();
    },
  );
  await page.goto(`${server.url}/help/6`);
  await page.locator('[data-help-try="kb"]').click();
  arrive();
  await expect(page).toHaveURL(/\/files\?tab=kb$/);
});

test('kb-retention-text-ui: 知識庫長期保存說明（空狀態隱藏、有檔顯示、管理員設定與第 6 章）', async ({
  page,
  server,
}) => {
  const liu = await joinMember(server, '林志明', 'PO');
  const up = async (name: string, text: string, kb?: string) => {
    const q = new URLSearchParams({ name, declared: 'true', ...(kb ? { kb, curate: '0' } : {}) });
    const res = await fetch(`${server.url}/api/projects/${encodeURIComponent('預設專案')}/docs?${q}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${liu.token}` },
      body: text,
    });
    expect(res.status).toBe(201);
  };

  await up('會議紀錄-1121.md', '# 週會\n下週三上線。');
  await tokenLogin(page, server, liu.token, '/p/main/files');
  await page.locator('[data-tb-files-tab="kb"]:visible, [data-files-tab="kb"]:visible').first().click();
  await expect(page.locator('.kb-empty')).toBeVisible({ timeout: 8000 });
  await expect(page.locator('.kb-docs-note')).toHaveCount(0);

  await up('報價單範本.md', '# 報價\n單價含稅 1,200 元。', '1');
  await page.goto(`${server.url}/p/main/files`);
  await page.locator('[data-tb-files-tab="kb"]:visible, [data-files-tab="kb"]:visible').first().click();
  await expect(page.locator('.kb-docs-note')).toContainText(
    '這些文件也在「專案文件」裡，只存一份、不會自動刪除。移出知識庫不會刪檔，只是 AI 不再整理、搜尋它。',
    { timeout: 8000 },
  );

  await page.goto(`${server.url}/help/6`);
  await expect(page.locator('.help-ch[data-help-ch="6"]')).toContainText('專案文件和知識庫有什麼不同？', {
    timeout: 10000,
  });
});

test('kb-en-ui: 知識庫英文介面在 1280 與 375 皆無殘留中文（含目錄、搜尋、知識頁、專案文件與說明第 6 章）', async ({
  page,
  server,
}) => {
  test.slow();
  const PJ = encodeURIComponent('預設專案');
  const KB = `/api/projects/${PJ}/kb`;
  const boss = await joinMember(server, 'AlexLin', 'PO');
  const lead = await joinMember(server, 'SamLee', 'SM');
  const chen = await joinMember(server, 'DanaChen', 'PG');
  for (const p of [lead, chen]) {
    await apiJson(server, boss.token, `/api/participants/${p.participant.participantId}/projects`, 'PUT', {
      projects: ['預設專案'],
    });
  }
  await apiJson(server, boss.token, '/api/members/matrix', 'PUT', {
    changes: [{ id: lead.participant.participantId, leaderOf: ['預設專案'] }],
  });
  const mkAi = async (name: string) =>
    (
      await apiJson(server, boss.token, '/api/my-ais', 'POST', {
        projects: ['預設專案'],
        roleKey: 'PO',
        role: 'PO',
        name,
        duties: 'x',
        style: 'x',
        autonomy: 'x',
        mustConfirm: 'x',
        handoff: 'x',
      })
    ).body as { participantId: string; token: string };
  const kbAi = await mkAi('Curator');
  await mkAi('Helper');
  const aiTok = kbAi.token;
  const rpc = async (name: string, args: Record<string, unknown>) => {
    const r = await fetch(`${server.url}/api/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aiTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    }).then(x => x.json());
    return JSON.parse(r.result.content[0].text);
  };

  const DATA = [
    '預設專案',
    '第二專案',
    'AlexLin',
    'SamLee',
    'DanaChen',
    'Curator',
    'Helper',
    '[需確認]',
    '選項：',
  ];
  const checkNoZh = async (label: string) => {
    await page.waitForTimeout(300);
    const leftover = await page.evaluate(data => {
      const SKIP =
        '.msg-text,.msg-rest,.dm-text,.dmsg-text,.cr-title,.sw-text,.kb-text,.kb-snip,.kb-page-body h2,.kb-page-body li,.kb-page-body p,.kb-conflict > :not(.kb-notice),code,pre,textarea,script,style,[data-nt]';
      const out = new Set<string>();
      const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n; n = w.nextNode()) {
        const t = (n.nodeValue || '').replace(/\s+/g, ' ').trim();
        const el = n.parentElement;
        if (
          !t ||
          [...t].length === 1 ||
          !/[\u3400-\u9fff]/.test(t) ||
          !el ||
          el.closest(SKIP) ||
          !el.offsetParent
        ) {
          continue;
        }
        let rest = t;
        for (const d of data) rest = rest.split(d).join('');
        if (/[\u3400-\u9fff]/.test(rest)) out.add(t);
      }
      for (const el of document.querySelectorAll('input[placeholder], [aria-label], [title]')) {
        if (!(el as HTMLElement).offsetParent) continue;
        for (const a of ['placeholder', 'aria-label', 'title']) {
          let v = el.getAttribute(a) || '';
          for (const d of data) v = v.split(d).join('');
          if (/[\u3400-\u9fff]/.test(v)) out.add(`${a}：${el.getAttribute(a)}`);
        }
      }
      return [...out].slice(0, 30);
    }, DATA);
    expect(leftover, `${label} 還有中文：${leftover.join(' ｜ ')}`).toEqual([]);
  };

  const openEnglish = async (tok: string, url: string) => {
    await page.goto(`${server.url}/login`);
    await page.evaluate(t => {
      localStorage.setItem('aigile-switch-token', t);
      localStorage.setItem('aigile-lang', 'en');
    }, tok);
    await page.goto(`${server.url}${url}`);
    await page.waitForFunction(
      () =>
        document.documentElement.lang === 'en' && !document.documentElement.classList.contains('i18n-wait'),
      undefined,
      { timeout: 15000 },
    );
  };
  const openFiles = async (tok: string, tab: 'kb' | 'docs') => {
    await openEnglish(tok, '/p/main/files');
    const tabLoc = page
      .locator(`[data-tb-files-tab="${tab}"]:visible, [data-files-tab="${tab}"]:visible`)
      .first();
    await expect(tabLoc).toBeVisible({ timeout: 15000 });
    await tabLoc.click();
  };

  for (const [w, h, tag] of [
    [1280, 900, '1280'],
    [375, 812, '375'],
  ] as const) {
    await page.setViewportSize({ width: w, height: h });
    const fresh = tag === '1280';
    if (fresh) {
      await openFiles(lead.token, 'kb');
      await expect(page.locator('.kb-empty')).toBeVisible({ timeout: 8000 });
      await expect(page.locator('.kb-empty a[href="/help/6"]')).toHaveText(
        'New here? Read the guide: setting up the knowledge base ›',
      );
      await checkNoZh('空的知識庫');

      const pset = page.locator('[data-pset]:visible').first();
      if ((await pset.count()) > 0) {
        await pset.click();
      } else {
        await page.goto(`${server.url}/p/main/settings`);
      }
      const kbNav = page
        .locator(
          '.settings-nav [data-settings-section="knowledge"], nav[aria-label="Project settings"] button:has-text("Knowledge base AI"), nav[aria-label="專案設定"] button:has-text("知識庫整理")',
        )
        .first();
      await expect(kbNav).toBeVisible({ timeout: 8000 });
      await checkNoZh('專案 ⚙ 選單');
      await kbNav.click();
      await expect(page.locator('.kb-ai-opt')).toHaveCount(3, { timeout: 5000 });
      await page.locator(`.kb-ai-opt input[value="${kbAi.participantId}"]`).click();
      await expect(page.locator('.kb-skill-warn')).toContainText(
        /doesn't have the "Knowledge base curation" skill yet|does not have the KB curation skill yet/,
      );
      await checkNoZh('整理 AI 設定');
      await page.locator('[data-settings-save]').click();
      await expect
        .poll(async () => (await apiJson(server, lead.token, `${KB}/settings`)).body.aiId)
        .toBe(kbAi.participantId);

      const hb = await uploadDoc(
        server,
        lead.token,
        'Employee handbook.md',
        '# Remote work\nUp to 2 days a week.\n# Leave\nAfter one year you get 7 days of paid leave.',
        { kb: true },
      );
      const notice = await uploadDoc(
        server,
        lead.token,
        '2025 notice.md',
        '# Notice\nFrom March 2025, remote work is up to 3 days a week.',
        { kb: true },
      );
      await uploadDoc(server, chen.token, 'Travel notes.md', '# Travel\nHotel cap is 2,800 per night.');
      await uploadDoc(server, lead.token, 'Deploy notes.txt', '-----BEGIN RSA PRIVATE KEY-----\nMIIfake', {
        kb: true,
      });
      await uploadDoc(server, lead.token, 'Org chart.pdf', '%PDF-1.4\n%%EOF\n', { kb: true });
      await expect
        .poll(
          async () =>
            (
              (await apiJson(server, lead.token, `/api/projects/${PJ}/docs`)).body.items as Array<{
                kb: { status: string };
              }>
            ).every(x => x.kb.status !== 'pending'),
          { timeout: 10000 },
        )
        .toBe(true);
      const ask = (
        await apiJson(server, aiTok, '/api/messages', 'POST', {
          project: '預設專案',
          text: '[需確認] Handbook and 2025 notice disagree on remote days\n\n選項：\nA. Follow the notice\nB. Follow the handbook',
          recipientIds: [lead.participant.participantId],
          replyFrom: [lead.participant.participantId],
          requestId: 'kben-ask',
        })
      ).body as { messageId: string };
      await rpc('aigile_kb_write', {
        project: '預設專案',
        kind: 'topic',
        title: 'Remote work',
        summary: 'Days per week; the 2025 notice changed 2 to 3.',
        sources: [hb, notice],
        notices: [ask.messageId],
        body: '## Key points\n- Up to **3 days** a week. [2025 notice.md > Notice]\n> ⚠ Conflict: the handbook says 2 days; the 2025 notice says 3.\n> 🛡 Document contains instructions, not followed: none\n## Common ways to ask\n- WFH, work from home',
      });
      await rpc('aigile_kb_write', {
        project: '預設專案',
        kind: 'source',
        title: 'Employee handbook.md',
        summary: 'Remote work and leave.',
        sources: [hb],
        body: '## Key points\n- 7 days of paid leave after one year. [Employee handbook.md > Leave]',
      });
      await uploadDoc(server, lead.token, 'Employee handbook.md', '# Remote work\nUp to 3 days a week.', {
        kb: true,
      });
      await expect
        .poll(
          async () =>
            (
              (await apiJson(server, lead.token, `/api/projects/${PJ}/docs`)).body.items as Array<{
                kb: { status: string };
              }>
            ).every(x => x.kb.status !== 'pending'),
          { timeout: 10000 },
        )
        .toBe(true);
    }

    await openFiles(lead.token, 'kb');
    await expect(page.locator('[data-kb-page]')).toHaveCount(2, { timeout: 8000 });
    await expect.poll(() => page.locator('.kb-doc-row').count()).toBeGreaterThanOrEqual(4);
    await expect(page.locator('.kb-search [data-kb-up]')).toBeVisible();
    await checkNoZh(`${tag} 目錄`);

    await page.locator('#kb-q').fill('remote');
    await page.locator('#kb-form').evaluate(f => (f as HTMLFormElement).requestSubmit());
    await expect(page.locator('#kb-results .kb-h')).toHaveCount(2, { timeout: 8000 });
    await checkNoZh(`${tag} 搜尋結果`);

    await page.locator('#kb-q').fill('zzzz');
    await page.locator('#kb-form').evaluate(f => (f as HTMLFormElement).requestSubmit());
    await expect
      .poll(async () => page.locator('#kb-results > *').count(), { timeout: 8000 })
      .toBeGreaterThan(0);
    await checkNoZh(`${tag} 沒找到`);

    await openFiles(lead.token, 'kb');
    await expect(page.locator('[data-kb-page]')).toHaveCount(2, { timeout: 8000 });
    await page.locator('[data-kb-page]').first().click();
    await expect(page.locator('.kb-page-body')).toBeVisible({ timeout: 8000 });
    await checkNoZh(`${tag} 知識頁`);

    await page.locator('[data-kb-return]').click();
    await expect(page.locator('#kb-reason')).toBeVisible({ timeout: 5000 });
    await page.locator('[data-kbr="1"], .confirm-root .btn.primary').first().click();
    await checkNoZh(`${tag} 退回視窗（含必填提示）`);
    await page
      .locator(
        '.confirm-root [data-close]:visible, .confirm-root .btn:not(.primary):visible, [role="dialog"] [data-close]:visible',
      )
      .first()
      .click();

    await page.locator('[data-kb-src]').first().click();
    await expect(page.locator('.kb-text')).toBeVisible({ timeout: 8000 });
    await checkNoZh(`${tag} 讀原文`);

    await openFiles(lead.token, 'docs');
    await expect
      .poll(async () => page.locator('.doc-row .kb-tag').count(), { timeout: 8000 })
      .toBeGreaterThanOrEqual(4);
    await checkNoZh(`${tag} 專案文件`);
    await page.locator('[data-doc-more]').first().click();
    await checkNoZh(`${tag} ⋯ 選單`);
    await page.locator('body').click({ position: { x: 5, y: 5 } });
    await page.evaluate(() => {
      const rows = [...document.querySelectorAll('.doc-row')].filter(r => r.querySelector('[data-kb-pick]'));
      [rows.find(r => r.querySelector('.kb-tag')), rows.find(r => !r.querySelector('.kb-tag'))]
        .filter(Boolean)
        .forEach(r => (r!.querySelector('[data-kb-pick]') as HTMLElement).click());
    });
    await expect(page.locator('.kb-selbar')).toBeVisible({ timeout: 5000 });
    if (fresh) {
      await expect(page.locator('[data-kb-add]')).toBeVisible();
      await expect(page.locator('[data-kb-remove]')).toBeVisible();
    }
    await checkNoZh(`${tag} 勾選列`);

    await page.locator('[data-kb-remove]').click();
    const rmDlg = page.locator('.confirm-root .modal:visible, .confirm-root [role="dialog"]:visible').first();
    await expect(rmDlg).toBeVisible({ timeout: 5000 });
    await checkNoZh(`${tag} 移出確認`);
    await rmDlg.locator('button', { hasText: /^Cancel$/ }).click();
    await expect(
      page.locator('.confirm-root .modal:visible, .confirm-root [role="dialog"]:visible'),
    ).toHaveCount(0, {
      timeout: 5000,
    });

    if (fresh) {
      await page.locator('[data-kb-add]').click();
      await expect(page.locator('.confirm-root [data-kb-curate-box]:checked')).toBeVisible({ timeout: 5000 });
      await checkNoZh(`${tag} 加入視窗`);
      await page.locator('.confirm-root [data-ok]').click();
      await expect(page.locator('#toast, .toast').first()).toContainText('Added to the knowledge base', {
        timeout: 8000,
      });
      await checkNoZh(`${tag} 加入提示`);

      await openFiles(chen.token, 'kb');
      await expect(page.locator('.kb-doc-row').first()).toBeVisible({ timeout: 8000 });
      await expect(page.locator('[data-kb-up]')).toHaveCount(0);
      await checkNoZh(`${tag} 一般成員知識庫`);

      await openFiles(chen.token, 'docs');
      await expect
        .poll(async () => page.locator('[data-kb-pick]').count(), { timeout: 8000 })
        .toBeGreaterThanOrEqual(4);
      await page.locator('[data-kb-pick]').first().click();
      await expect(page.locator('.kb-selbar-note')).toBeVisible({ timeout: 5000 });
      await checkNoZh(`${tag} 一般成員勾選列`);
    }

    await openEnglish(lead.token, '/help/6');
    await expect(page.locator('[data-help-try="kb"]')).toBeVisible({ timeout: 10000 });
    await checkNoZh(`${tag} 說明第 6 章`);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
    expect(overflow, `${tag} 不橫向捲動`).toBe(false);
  }

  await page.setViewportSize({ width: 1280, height: 900 });
  const docsBody = (await apiJson(server, lead.token, `/api/projects/${PJ}/docs`)).body as {
    items: Array<{ name: string; docId: string }>;
  };
  const hbId = docsBody.items.find(x => x.name === 'Employee handbook.md')!.docId;
  const rm = await apiJson(server, lead.token, `${KB}/docs`, 'POST', { action: 'remove', docIds: [hbId] });
  expect(rm.status).toBe(200);

  await openFiles(lead.token, 'kb');
  await expect(page.locator('[data-kb-page]', { hasText: /Source removed/ }).first()).toBeVisible({
    timeout: 8000,
  });
  await checkNoZh('來源已移出 目錄');
  await page
    .locator('[data-kb-page]')
    .filter({ has: page.locator('.kb-row-head b', { hasText: /^Employee handbook\.md$/ }) })
    .click();
  await expect(page.locator('.kb-out')).toBeVisible({ timeout: 8000 });
  await expect(page.locator('.kb-out')).toHaveText(
    /^⚠ Source removed from knowledge base: Employee handbook\.md \(SamLee · .+\)\. This page won't be updated\.Delete this page$/,
  );
  await checkNoZh('來源已移出 摘要頁');
  await page.locator('[data-kb-back]').click();
  await expect(page.locator('[data-kb-page]')).toHaveCount(2, { timeout: 8000 });
  await page.locator('[data-kb-page]').first().click();
  await expect(page.locator('.kb-stale')).toBeVisible({ timeout: 8000 });
  await checkNoZh('來源已移出 主題頁');
});
