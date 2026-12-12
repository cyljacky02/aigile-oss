import fs from 'node:fs';
import { expect, type Page } from '@playwright/test';
import { admin, passwordLogin, react, test, type Server } from './server';

const AI = {
  projects: ['預設專案'],
  roleKey: 'PG',
  role: '程式開發',
  duties: 'x',
  style: 'x',
  autonomy: 'x',
  mustConfirm: 'x',
  handoff: 'x',
};

for (const ignored of [false, true]) {
  test(
    ignored
      ? 'ignored force stop still launches directly'
      : 'open window launches again without confirmation',
    async ({ page, server }) => {
      test.skip(!react, 'React launcher UI');
      const token = await server.createAdmin();
      const ai = await server.post('/api/my-ais', { ...AI, name: '小幫手' }, token);
      const id = ai.participantId;
      if (ignored) {
        const response = await fetch(`${server.url}/api/my-ais`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        expect(response.ok).toBe(true);
        const data = await response.json();
        const item = data.items.find((entry: { participantId: string }) => entry.participantId === id);
        item.forceStop = { state: 'ignored', beats: 3 };
        await page.route('**/api/my-ais', route => route.fulfill({ json: data }));
      }
      await page.route('**/api/launcher', route =>
        route.fulfill({
          json: {
            ais: {
              [id]: {
                registered: true,
                launcherOnline: true,
                launcherName: 'PC',
                running: true,
                runningSince: new Date(Date.now() - 3600000).toISOString(),
                ...(ignored ? {} : { window: { online: true, canStop: false, jobIds: ['ljob_old'] } }),
              },
            },
            launchers: [],
            logs: [],
          },
        }),
      );
      let sends = 0;
      await page.route(`**/api/my-ais/${id}/launch`, route => {
        sends++;
        expect(route.request().postDataJSON()).toEqual({});
        return route.fulfill({ json: { ok: true } });
      });
      await page.addInitScript(() => localStorage.setItem('aigile-lang', 'zh'));
      await page.goto(server.url);
      await passwordLogin(page, admin.username, admin.password);
      await expect(page.getByTestId('app')).toBeVisible();
      await page.goto(server.url + '/my-ai');
      const row = page.getByTestId('ai-row');
      const start = row.getByRole('button', { name: '自動啟動', exact: true });
      if (ignored) await expect(row.getByRole('button', { name: '怎麼停？', exact: true })).toBeVisible();
      await start.click();
      await expect.poll(() => sends).toBe(1);
    },
  );
}

async function open(page: Page, server: Server, names: string[], lang = 'zh') {
  const token = await server.createAdmin();
  for (const name of names) await server.post('/api/my-ais', { ...AI, name }, token);
  await page.addInitScript(l => localStorage.setItem('aigile-lang', l), lang);
  await page.goto(server.url);
  await passwordLogin(page, admin.username, admin.password);
  await expect(page.getByTestId('app')).toBeVisible();
  await page.goto(server.url + '/my-ai');
  return token;
}

test('空清單', async ({ page, server }) => {
  await open(page, server, []);
  await expect(page.getByText('還沒有 AI。選一個角色範例，建一隻開始。')).toBeVisible();
});

test('一列一隻；展開看設定、選工具記得住', async ({ page, server }) => {
  await open(page, server, ['小幫手']);
  const row = page.getByTestId('ai-row');
  await expect(row.getByTestId('ai-status')).toContainText('還沒接上');
  await expect(row.getByTestId('ai-status')).toContainText('還沒選工具');
  await row.getByText('小幫手').first().click();
  await row.getByTestId('ai-tool-codex').click();
  await expect(row.getByTestId('ai-tool-codex')).toHaveAttribute('aria-pressed', 'true');
  await row.getByTestId('ai-tab-set').click();
  await expect(row.getByTestId('ai-panel')).toContainText('主要職責');
  await page.reload();
  await expect(page.getByTestId('ai-row')).toContainText('Codex');
});

test('一行啟動記住終端機選擇並傳給伺服器', async ({ page, server }) => {
  await open(page, server, ['小幫手']);
  const row = page.getByTestId('ai-row');
  await row.getByText('小幫手').first().click();
  await row.getByTestId('ai-tool-codex').click();
  const tabs = row.getByRole('tablist', { name: '終端機' });
  const expected = /windows/i.test(await page.evaluate(() => navigator.userAgent)) ? 'PowerShell' : 'bash';
  await expect(tabs.getByRole('tab', { name: expected })).toHaveAttribute('aria-selected', 'true');
  await tabs.getByRole('tab', { name: expected }).focus();
  await page.keyboard.press('End');
  await expect(tabs.getByRole('tab', { name: 'bash' })).toBeFocused();
  await expect(tabs.getByRole('tab', { name: 'bash' })).toHaveAttribute('aria-selected', 'true');
  await tabs.getByRole('tab', { name: 'cmd', exact: true }).click();
  await page.reload();
  await row.getByText('小幫手').first().click();
  await expect(tabs.getByRole('tab', { name: 'cmd', exact: true })).toHaveAttribute('aria-selected', 'true');
  let chosen = '';
  await page.route('**/onboarding-link', route => {
    chosen = route.request().postDataJSON().shell;
    return route.fulfill({ json: { startLine: 'fixture' } });
  });
  await (react ? row.getByTestId('ai-copy-start') : row.locator('[data-act="start"]')).click();
  await expect.poll(() => chosen).toBe('cmd');
});

test('停用、重新啟用、打名字才能刪除', async ({ page, server }) => {
  await open(page, server, ['小幫手']);
  const row = page.getByTestId('ai-row');
  await row.getByTestId('ai-more').click();
  await page.getByTestId('ai-menu-disable').click();
  await page.getByTestId('confirm-ok').click();
  await expect(row.getByTestId('ai-status')).toContainText('已停用');
  await row.getByTestId('ai-more').click();
  await page.getByTestId('ai-menu-enable').click();
  await expect(row.getByTestId('ai-status')).toContainText('還沒接上');
  await row.getByTestId('ai-more').click();
  await page.getByTestId('ai-menu-delete').click();
  await expect(page.getByTestId('confirm-ok')).toBeDisabled();
  await page.getByTestId('confirm-expect').fill('小幫手');
  await page.getByTestId('confirm-ok').click();
  await expect(page.getByTestId('ai-row')).toHaveCount(0);
});

test('英文介面沒有殘留中文', async ({ page, server }) => {
  await open(page, server, ['helper'], 'en');
  const row = page.getByTestId('ai-row');
  await row.getByText('helper').first().click();
  await expect(row.getByTestId('ai-panel')).toBeVisible();
  const main = await page.locator('#page-work').innerText();
  expect(main.replace(/預設專案|程式開發/g, '')).not.toMatch(/[一-鿿]/);
  await row.getByTestId('ai-more').click();
  await page.getByTestId('ai-menu-disable').click();
  expect(await page.locator('.confirm-root').innerText()).not.toMatch(/[一-鿿]/);
});

test.describe('我的 AI 比對', () => {
  const out = process.env.SHOTS;
  test.skip(!out, '只在要出比對截圖時跑');
  test.use({ viewport: { width: 1280, height: 800 } });
  for (const lang of ['zh', 'en'])
    test(`清單 ${lang}`, async ({ page, server }) => {
      await open(page, server, ['小幫手', 'helper'], lang);
      await page
        .getByTestId('ai-row')
        .first()
        .getByText(/小幫手|helper/)
        .first()
        .click();
      await expect(page.getByTestId('ai-panel')).toBeVisible();
      await page.waitForTimeout(1500); // 只為截圖
      const name = `${out}/myai-${lang}-${react ? 'react' : 'old'}`;
      await page.screenshot({ path: name + '.png' });
      fs.writeFileSync(name + '.txt', (await page.locator('#page-work').innerText()).replace(/\n+/g, '\n'));
    });
});

test('在電腦上跑：沒有電腦就給配對指令', async ({ page, server }) => {
  await open(page, server, ['小幫手']);
  const row = page.getByTestId('ai-row');
  await row.getByTestId('ai-more').click();
  await page.getByTestId('ai-menu-reissue').waitFor();
  await page.keyboard.press('Escape');
  await row.getByText('小幫手').first().click();
  await row.getByTestId('ai-tool-codex').click();
  await row.getByTestId('ai-more').click();
  await page.getByTestId('ai-menu-local-change').click();
  // 舊版「我的 AI」本身也是 dialog，用類名指定這一個
  const dialog = page.locator('.ma-launch-dialog');
  await expect(dialog).toContainText('在電腦上跑 · 小幫手');
  await expect(dialog).toContainText(/echo [A-HJKMNP-Z2-9]{8} \| .* --otp-stdin/);
  await expect(page.getByTestId('launch-go')).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

test('強制停止要勾確認，停了可以恢復', async ({ page, server }) => {
  await open(page, server, ['小幫手']);
  const row = page.getByTestId('ai-row');
  await row.getByTestId('ai-more').click();
  await page.getByTestId('ai-menu-force-stop').click();
  await expect(page.getByTestId('fs-go')).toBeDisabled();
  await page.getByTestId('fs-ok').check();
  await page.getByTestId('fs-go').click();
  await expect(row.getByTestId('ai-status')).toContainText(/停止/);
});

test('在電腦上跑：工具下拉選得到、Esc 只收選單', async ({ page, server }) => {
  await open(page, server, ['小幫手']);
  const row = page.getByTestId('ai-row');
  await row.getByText('小幫手').first().click();
  await row.getByTestId('ai-tool-codex').click();
  await row.getByTestId('ai-more').click();
  await page.getByTestId('ai-menu-local-change').click();
  const dialog = page.locator('.ma-launch-dialog');
  await dialog.locator('.ui-sel-btn').last().click();
  await page.locator('.ui-sel-opt', { hasText: 'Claude Code' }).click();
  await expect(dialog.locator('.ui-sel-btn').last()).toContainText('Claude Code');
  await dialog.locator('.ui-sel-btn').last().click();
  await page.keyboard.press('Escape');
  await expect(page.locator('.ui-sel-menu')).toBeHidden();
  await expect(dialog).toBeVisible();
});

test('新增、重名擋在名稱欄、改名', async ({ page, server }) => {
  await open(page, server, ['小幫手']);
  await page.getByRole('button', { name: '＋ 新增 AI' }).click();
  const form = page.locator('#ai-form');
  const name = form.locator('input[name="name"]');
  await expect(name).not.toHaveValue('');
  await expect(form.locator('textarea[name="duties"]')).not.toHaveValue('');
  await form.locator('input[name="proj"]').first().check();
  await name.fill('小幫手');
  await page.getByRole('button', { name: '建立 AI' }).click();
  await expect(form.locator('label:has(input[name="name"]) .field-err')).toBeVisible();
  await name.fill('新同事');
  await page.getByRole('button', { name: '建立 AI' }).click();
  await expect(page.getByText('已建立 新同事。')).toBeVisible();
  await page.getByRole('button', { name: '關閉' }).last().click();

  const row = page.getByTestId('ai-row').filter({ hasText: '新同事' });
  await row.getByTestId('ai-more').click();
  await page.getByRole('menuitem', { name: '編輯名稱、角色、專案' }).click();
  await expect(name).toHaveValue('新同事');
  await name.fill('老同事');
  await page.getByRole('button', { name: '儲存變更' }).click();
  await expect(form).toHaveCount(0);
  await expect(page.getByTestId('ai-row').filter({ hasText: '老同事' })).toBeVisible();
});

test('接入分頁：選工具後出現兩種接法，複製一行啟動', async ({ page, server, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await open(page, server, ['小幫手']);
  const row = page.getByTestId('ai-row');
  await row.getByText('小幫手').first().click();
  await expect(row.getByText('選好工具，這裡會告訴你怎麼接')).toBeVisible();
  await row.getByTestId('ai-tool-claude').click();
  await expect(row.getByText('第 2 步：選一種接法')).toBeVisible();
  await expect(row.locator('.ma-way[data-way="run"]')).toBeVisible();
  await row.getByRole('button', { name: '複製一行啟動' }).click();
  await expect(page.getByText('已複製一行啟動', { exact: false }).first()).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('aigile');
  await row.getByText('進階', { exact: true }).click();
  await row.getByRole('button', { name: '複製接入文字' }).click();
  await expect(page.getByText('已複製 Claude Code 版接入文字', { exact: false }).first()).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('setup.md');
});

test('長期授權：勾一項存起來，伺服器真的有記下', async ({ page, server }) => {
  await open(page, server, ['小幫手']);
  const row = page.getByTestId('ai-row');
  await row.getByTestId('ai-more').click();
  await page.getByRole('menuitem', { name: '編輯名稱、角色、專案' }).click();
  await page.getByRole('button', { name: '取消' }).click();
  await row.getByText('小幫手').first().click();
  await row.getByTestId('ai-tab-set').click();
  await row.locator('.ai-grants').getByRole('button', { name: '設定' }).click();
  const first = page.locator('#gr-form input[name="items"]').first();
  const key = await first.getAttribute('value');
  await first.check();
  const saved = page.waitForResponse(r => r.url().includes('/grants') && r.request().method() === 'PUT');
  await page.getByRole('button', { name: '儲存', exact: true }).click();
  const response = await saved;
  expect(response.ok()).toBe(true);
  expect((await response.json()).items.map((i: { key: string }) => i.key)).toEqual([key]);
  await page.getByRole('button', { name: '不用' }).click();
  await page.reload();
  await row.getByText('小幫手').first().click();
  await row.getByTestId('ai-tab-set').click();
  await expect(row.locator('.ai-grants')).toContainText('（到 ');
});

test('技能分頁：看腳本、允許後開同步清單，伺服器記下允許', async ({ page, server }) => {
  const auth = await open(page, server, ['小幫手']);
  const uploaded = (await server.post(
    '/api/projects/' + encodeURIComponent('預設專案') + '/skills',
    {
      files: [
        { path: 'SKILL.md', text: '---\nname: hello\ndescription: say hello\n---\nHello' },
        { path: 'scripts/run.sh', text: '# print hello\necho hello' },
      ],
    },
    auth,
  )) as unknown as { id?: string; skill?: { id: string } };
  const skillId = uploaded.id ?? uploaded.skill?.id;
  await server.post(`/api/skills/${skillId}/review`, { action: 'approve', note: '' }, auth).catch(() => {});
  await page.reload();
  const row = page.getByTestId('ai-row');
  await row.getByText('小幫手').first().click();
  await row.getByTestId('ai-tab-skills').click();
  await expect(row.locator('.sk-row')).toContainText('hello');
  await row.getByRole('button', { name: '看腳本' }).click();
  await expect(page.getByText('echo hello')).toBeVisible();
  // 舊版要先開過技能庫才有「改」，這段只驗 React 版
  if (react) {
    // 改發給誰：指定這隻 AI，存了伺服器要記得
    await page.getByRole('button', { name: '改', exact: true }).click();
    await page.getByRole('radio', { name: '指定 AI' }).click();
    await page.locator('.sk-to-ai').first().click();
    const target = page.waitForResponse(r => r.url().includes('/target') && r.request().method() === 'PUT');
    await page.getByRole('button', { name: '儲存', exact: true }).click();
    const response = await target;
    expect(response.ok()).toBe(true);
    expect(response.request().postDataJSON().aiIds).toHaveLength(1);
  }
  await page.keyboard.press('Escape');
  await row.getByRole('button', { name: '允許並同步到這台' }).click();
  const saved = page.waitForResponse(r => r.url().includes('/skills/') && r.request().method() === 'PUT');
  await page.getByTestId('confirm-ok').click();
  expect((await saved).ok()).toBe(true);
  await expect(page.getByText('依專案分段，每隻 AI 一列', { exact: false })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(row.getByRole('button', { name: '收回允許' })).toBeVisible();
});

test('我的電腦：取消登記要先勾解除綁定，送出的內容正確', async ({ page, server }) => {
  const computer = {
    id: 'lc_1',
    name: '測試電腦',
    platform: 'win32',
    online: true,
    folders: ['/work/demo'],
    folderUsage: [{ folder: '/work/demo', generation: 'gen_1', lastUsedAt: null }],
    openSessions: [],
    ais: [{ aiId: 'p_x', name: '小幫手', folder: '/work/demo', running: false, sessionIds: [] }],
  };
  await page.route('**/api/launcher', route =>
    route.fulfill({ json: { ais: {}, launchers: [computer], logs: [] } }),
  );
  let sent: unknown;
  await page.route('**/api/launchers/lc_1/unregister-folder', route => {
    sent = route.request().postDataJSON();
    return route.fulfill({ json: { untied: 1 } });
  });
  await open(page, server, ['小幫手']);
  await page.getByRole('button', { name: '管理', exact: true }).click();
  await page.locator('.ma-folder-row summary').click();
  await page.getByRole('button', { name: '取消登記…' }).click();
  const submit = page.getByRole('button', { name: '取消登記', exact: true });
  await expect(submit).toBeDisabled();
  await page.getByRole('checkbox', { name: '同時解除它的綁定' }).check();
  await submit.click();
  await expect(page.getByText('已取消登記 demo', { exact: false })).toBeVisible();
  expect(sent).toEqual({
    folder: '/work/demo',
    generation: 'gen_1',
    confirmedAiIds: ['p_x'],
    manuallyClosed: false,
    sessionIds: [],
  });
});

test('六隻以上才有搜尋；打字篩、清除還原', async ({ page, server }) => {
  await open(page, server, ['甲', '乙', '丙', '丁', '戊', '小幫手']);
  await expect(page.getByTestId('ai-row')).toHaveCount(6);
  await page.locator('input.fb-q').fill('小幫');
  await expect(page.getByTestId('ai-row')).toHaveCount(1);
  await page.getByRole('button', { name: '清除篩選' }).first().click();
  await expect(page.getByTestId('ai-row')).toHaveCount(6);
});

test('清除篩選看實際條件，清完焦點回搜尋欄', async ({ page, server }) => {
  await open(page, server, ['甲', '乙', '丙', '丁', '戊', '小幫手']);
  const rows = page.getByTestId('ai-row');
  const clear = page.getByRole('button', { name: '清除篩選' });
  await expect(clear).toHaveCount(0);
  // 條件剛好符合全部：筆數不變，清除還是要有
  await page.locator('input.fb-q').fill('甲');
  await expect(rows).toHaveCount(1);
  await page.locator('input.fb-q').fill('');
  await expect(clear).toHaveCount(0);
  const role = page.locator('select.fb-sel[aria-label="角色"]');
  const values = await role.locator('option').evaluateAll(os => os.map(o => (o as HTMLOptionElement).value));
  await role.selectOption(values.find(Boolean)!);
  await expect(rows).toHaveCount(6);
  await expect(clear).toBeVisible();
  await clear.click();
  await expect(role).toHaveValue('');
  await expect(clear).toHaveCount(0);
  await expect(page.locator('input.fb-q')).toBeFocused();
});

test('我的電腦：複製路徑顯示結果，被拒絕時選起路徑', async ({ page, server, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const computer = {
    id: 'lc_1',
    name: '測試電腦',
    platform: 'win32',
    online: true,
    folders: ['/work/demo'],
    folderUsage: [{ folder: '/work/demo', generation: 'gen_1', lastUsedAt: null }],
    openSessions: [],
    ais: [],
  };
  await page.route('**/api/launcher', route =>
    route.fulfill({ json: { ais: {}, launchers: [computer], logs: [] } }),
  );
  await open(page, server, ['小幫手']);
  await page.getByRole('button', { name: '管理', exact: true }).click();
  await page.locator('.ma-folder-row summary').click();
  const note = page.locator('.ma-copy-note');
  await page.getByRole('button', { name: '複製路徑' }).click();
  await expect(note).toHaveText('✓ 已複製路徑');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('/work/demo');

  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: () => Promise.reject(new Error('denied')) },
      configurable: true,
    });
  });
  await page.getByRole('button', { name: '複製路徑' }).click();
  await expect(note).toContainText('沒能複製');
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe('/work/demo');
});

test('我的電腦：改名用小視窗，確定才送出、取消不送', async ({ page, server }) => {
  const computer = {
    id: 'lc_1',
    name: '測試電腦',
    platform: 'win32',
    online: true,
    folders: [],
    folderUsage: [],
    openSessions: [],
    ais: [],
  };
  const patches: unknown[] = [];
  await page.route('**/api/launcher', route =>
    route.fulfill({ json: { ais: {}, launchers: [computer], logs: [] } }),
  );
  await page.route('**/api/launchers/lc_1', route => {
    patches.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true } });
  });
  await open(page, server, ['小幫手']);
  await page.getByRole('button', { name: '管理', exact: true }).click();
  const rename = page.getByRole('button', { name: '改名', exact: true });
  await rename.click();
  const dialog = page.getByRole('dialog', { name: '電腦改名' });
  await expect(page.locator('#pn-input')).toHaveValue('測試電腦');
  await expect(dialog.locator('.pn-count')).toHaveText('4 / 80');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(rename).toBeFocused();
  expect(patches).toEqual([]);
  await rename.click();
  await page.locator('#pn-input').fill('書房電腦');
  await page.locator('[data-pn="1"]').click();
  await expect.poll(() => patches).toEqual([{ name: '書房電腦' }]);
});

test('雲端分頁：每輪上限和再跑一輪送對內容', async ({ page, server }) => {
  const cloud = {
    state: 'ok',
    model: 'demo',
    kindLabel: 'demo',
    maxTools: 20,
    maxTokens: 50000,
    today: { runs: 1, tokens: 1200 },
    runs: [{ startedAt: new Date().toISOString(), reason: '', tools: 2, tokens: 1200, result: 'replied' }],
  };
  await page.route('**/api/my-ais', async route => {
    if (route.request().method() !== 'GET') return route.continue();
    const data = await (await route.fetch({ maxRetries: 2 })).json();
    data.items = data.items.map((a: object) => ({ ...a, cloud }));
    return route.fulfill({ json: data });
  });
  let limit: unknown;
  let ran = false;
  await page.route('**/api/my-ais/*/cloud', route => {
    limit = route.request().postDataJSON();
    return route.fulfill({ json: { cloud } });
  });
  await page.route('**/api/my-ais/*/cloud/run', route => {
    ran = true;
    return route.fulfill({ json: { started: true, cloud } });
  });
  await open(page, server, ['小幫手']);
  const row = page.getByTestId('ai-row');
  await row.getByText('小幫手').first().click();
  const panel = row.locator('.cl-panel');
  await expect(panel).toContainText('每輪上限：最多 20 次工具');
  await panel.getByRole('button', { name: '再跑一輪' }).click();
  await expect(page.getByText('已叫醒，再跑一輪')).toBeVisible();
  expect(ran).toBe(true);
  await panel.getByRole('button', { name: '每輪上限' }).click();
  await page.getByLabel('每輪工具次數').fill('30');
  await page.getByRole('button', { name: '儲存', exact: true }).click();
  await expect(page.getByText('已儲存每輪上限')).toBeVisible();
  expect(limit).toEqual({ maxTools: 30, maxTokens: 50000 });
  // Finish intercepted refreshes before the per-test server is stopped.
  await page.unrouteAll({ behavior: 'wait' });
});

test('雲端 AI 選單顯示每輪上限，不顯示本機接入動作', async ({ page, server }) => {
  await page.route('**/api/my-ais', async route => {
    if (route.request().method() !== 'GET') return route.continue();
    const data = await (await route.fetch()).json();
    data.items = data.items.map((a: object) => ({
      ...a,
      cloud: { state: 'ok', model: 'demo', kindLabel: 'demo', maxTools: 20, maxTokens: 50000, runs: [] },
    }));
    return route.fulfill({ json: data });
  });
  await open(page, server, ['雲端助手']);
  await page.getByTestId('ai-row').getByTestId('ai-more').click();
  const menu = page.getByRole('menu');
  await expect(menu.getByTestId('ai-menu-cloud-limit')).toBeVisible();
  await expect(menu.getByTestId('ai-menu-disable')).toBeVisible();
  await expect(menu.getByTestId('ai-menu-delete')).toBeVisible();
  await expect(menu.getByTestId('ai-menu-skills')).toHaveCount(0);
  await expect(menu.getByTestId('ai-menu-conn')).toHaveCount(0);
});

test('已過期 AI 選單保留手動接入但不提供複製 Token', async ({ page, server }) => {
  await page.route('**/api/my-ais', async route => {
    if (route.request().method() !== 'GET') return route.continue();
    const data = await (await route.fetch()).json();
    data.items = data.items.map((a: object) => ({ ...a, expiresAt: '2020-01-01T00:00:00.000Z' }));
    return route.fulfill({ json: data });
  });
  await open(page, server, ['過期助手']);
  await page.getByTestId('ai-row').getByTestId('ai-more').click();
  const menu = page.getByRole('menu');
  await expect(menu.getByTestId('ai-menu-conn')).toBeVisible();
  await expect(menu.getByTestId('ai-menu-reissue')).toBeVisible();
  await expect(menu.getByTestId('ai-menu-token')).toHaveCount(0);
});

test('雲端出錯：管理員看到「到模型設定」並開到那個專案', async ({ page, server }) => {
  test.skip(process.env.WEB !== 'react', '舊版沒有這個畫面');
  const cloud = {
    state: 'error',
    stateNote: '金鑰失效',
    model: 'demo',
    kindLabel: 'demo',
    maxTools: 20,
    maxTokens: 50000,
    today: { runs: 0, tokens: 0 },
    runs: [],
  };
  await page.route('**/api/my-ais', async route => {
    if (route.request().method() !== 'GET') return route.continue();
    const data = await (await route.fetch()).json();
    data.items = data.items.map((a: object) => ({ ...a, cloud }));
    return route.fulfill({ json: data });
  });
  await open(page, server, ['小幫手']);
  const row = page.getByTestId('ai-row');
  await row.getByText('小幫手').first().click();
  await expect(row.locator('.cl-alert')).toContainText('金鑰失效');
  await row.locator('.cl-alert').getByRole('button', { name: '到模型設定' }).click();
  if (react) {
    await expect(page).toHaveURL(/settings.*models|models.*settings/);
  } else {
    await expect(page.locator('#mc-proj')).toBeVisible();
    await expect(page.locator('.modal').filter({ has: page.locator('#mc-proj') })).toContainText(
      '模型設定 · 預設專案',
    );
  }
});

test('直接打開這頁：上方列的按鈕馬上就在', async ({ page, server }) => {
  const token = (await server.post('/api/join', { name: '林志明', role: 'PO' })).token;
  await server.post('/api/my-ais', { ...AI, name: '小幫手' }, token);
  await page.addInitScript(() => localStorage.setItem('aigile-lang', 'zh'));
  await page.goto(server.url + '/login');
  await page.evaluate(x => localStorage.setItem('aigile-switch-token', x), token);
  await page.goto(server.url + '/my-ai');
  await expect(page.getByTestId('ai-row')).toBeVisible();
  await expect(page.getByRole('button', { name: '＋ 新增 AI' })).toBeVisible();
});
