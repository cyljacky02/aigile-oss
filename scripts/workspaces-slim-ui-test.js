// 畫面測試：PLAT-755「工作區」視窗瘦身＋管理後台五處搬遷＋全站「工作區」命名統一
// 用法：node scripts/workspaces-slim-ui-test.js（設 WORKSPACE_SHOTS=資料夾 可存截圖）
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert';
process.env.AIGILE_WEB_DIR = 'dist';
const { startKit, findBrowser, until, sleep } = await import('./browser-kit.js');

if (!findBrowser()) {
  console.log('workspaces-slim-ui-test：略過（找不到 Chrome／Edge）');
  process.exit(0);
}

const kit = await startKit('wslim');
try {
  const { call } = kit;
  const admin = await kit.deviceJoin('劉昱志', 'wslim-owner', { role: 'PO' });
  const dev = (await call(null, '/api/join', 'POST', { name: '小美', role: 'PG' })).body;
  await call(admin.token, `/api/participants/${dev.participant.participantId}/projects`, 'PUT', {
    projects: ['預設專案'],
  });

  const { js, login, cdp } = await kit.browser(1280, 900);
  const shotDir = process.env.WORKSPACE_SHOTS || '';
  const shot = async name => {
    if (!shotDir) return;
    fs.mkdirSync(shotDir, { recursive: true });
    fs.writeFileSync(
      path.join(shotDir, `${name}.png`),
      Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).result.data, 'base64'),
    );
  };
  const hscroll = () => js('document.documentElement.scrollWidth > innerWidth + 1');

  await login(admin.token, '/hub');
  await until(() => js("!!document.querySelector('.topbar .av-btn')"), 8000, 'topbar avatar');

  // 1. 工作區視窗（只有 1 個工作區：切換灰掉 + 沒有別的可切換）
  await until(
    () =>
      js(`(() => {
        const item = document.querySelector('[data-av="workspaces"]');
        if (item) return true;
        const btn = document.querySelector('.topbar .av-btn');
        if (btn) {
          btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
          btn.click();
        }
        return !!document.querySelector('[data-av="workspaces"]');
      })()`),
    8000,
    'workspaces menu item',
  );
  await js("document.querySelector('[data-av=\"workspaces\"]').click()");
  await until(() => js("!!document.querySelector('.modal [data-switch-workspace]')"), 5000, 'workspaces modal');

  const singleText = await js("document.querySelector('.modal').innerText");
  assert.match(singleText, /沒有別的可切換/, '只有一個工作區時應提示沒有別的可切換');
  assert.equal(
    await js("document.querySelector('.modal [data-switch-workspace]').disabled"),
    true,
    '只有一個工作區時切換鈕應灰掉',
  );
  assert.equal(await js("!!document.querySelector('.modal [data-go-admin]')"), true, '管理員應看到前往管理後台');
  assert.equal(singleText.includes('建案申請紀錄'), false, '工作區視窗不應再有建案申請紀錄');
  assert.equal(singleText.includes('工作區名冊'), false, '工作區視窗不應再有工作區名冊');
  assert.equal(singleText.includes('加入工作區成員'), false, '不應再有手打 ID 加人');
  await shot('1-workspace-modal-single');

  // 同名建立工作區失敗：紅字在輸入框下方、視窗不關
  await js("document.querySelector('.modal input[required]').focus()");
  await cdp('Input.insertText', { text: '預設工作區' });
  await sleep(100);
  await js("document.querySelector('.modal form button[type=\"submit\"]').click()");
  await until(() => js("!!document.querySelector('.modal [role=\"alert\"]')"), 5000, 'duplicate workspace error');
  assert.match(await js("document.querySelector('.modal [role=\"alert\"]').textContent"), /同名/);
  assert.equal(await js("document.querySelector('.modal input[required]').value"), '預設工作區', '失敗後應保留輸入');

  // 建立新工作區成功
  await js("(() => { const i = document.querySelector('.modal input[required]'); i.focus(); i.select(); })()");
  await cdp('Input.insertText', { text: '研發二部' });
  await sleep(100);
  await js("document.querySelector('.modal form button[type=\"submit\"]').click()");
  await until(() => js("!!document.querySelector('.modal') && !document.querySelector('.modal').innerText.includes('沒有別的可切換') && document.querySelector('.modal input[required]').value === ''"), 5000, 'new workspace created');
  await shot('2-workspace-modal-created');

  // 2. 前往管理後台 -> 檢查 5 個位置與「工作區」命名
  await js("document.querySelector('.modal [data-go-admin]').click()");
  await until(() => js("!!document.querySelector('[data-testid=\"admin-page\"]')"), 8000, 'admin page');
  assert.match(await js("document.querySelector('.adm-exit').textContent"), /工作區/, '左側返回應改為工作區');
  assert.match(await js("document.querySelector('[data-adm=\"accounts\"]').textContent"), /帳號與權限/, '帳號與救援應改名為帳號與權限');
  assert.equal(await hscroll(), false, '後台 1280 不應有水平捲軸');

  // 工作區成員頁：有工作區成員與角色＋加入成員清單按鈕
  await js("document.querySelector('[data-adm=\"roster\"]').click()");
  await until(() => js("!!document.querySelector('[data-workspace-roster-panel]')"), 5000, 'workspace roster panel');
  await js("document.querySelector('[data-open-ws-add-member]').click()");
  await until(() => js("document.querySelector('.modal')?.innerText.includes('加入成員')"), 5000, 'add members modal');
  assert.match(await js("document.querySelector('.modal').innerText"), /不在這個工作區/);
  await shot('3-admin-members-picker');
  await js("document.querySelector('.modal button[aria-label], .modal .modal-x')?.click()");
  await sleep(200);

  // 稽核與儲存頁：平台預設 + 這個工作區同卡對照，無問號
  await js("document.querySelector('[data-adm=\"audit\"]').click()");
  await until(() => js("!!document.querySelector('[data-retention-pair]') && !document.querySelector('.adm-ttl').innerText.includes('載入中')"), 15000, 'retention pair');
  const ttlText = await js("document.querySelector('.adm-ttl').innerText");
  assert.match(ttlText, /平台預設/);
  assert.match(ttlText, /這個工作區/);
  assert.equal(ttlText.includes('跟平台預設 ?'), false, '不應再出現跟平台預設 ?');
  await shot('4-admin-audit-retention');

  // 工作區設定頁：建案政策三單選 + 工作區名稱/密碼
  await js("document.querySelector('[data-adm=\"group\"]').click()");
  await until(() => js("!!document.querySelector('[data-workspace-policy]')"), 5000, 'workspace policy');
  const grpText = await js("document.querySelector('.adm-main').innerText");
  assert.match(grpText, /工作區名稱/);
  assert.match(grpText, /工作區密碼/);
  assert.match(grpText, /誰可以建立專案/);
  await shot('5-admin-workspace-settings');

  // 切換成「成員需申請」並由一般成員送出建案申請，回待處理頁核准
  await js("document.querySelector('[data-workspace-policy] input[value=\"approval\"]').click()");
  await sleep(400);
  const reqRes = await call(dev.token, '/api/project-creation-requests', 'POST', {
    requestId: 'req-1',
    name: '官網改版',
    reason: '新版首頁',
  });
  assert.equal(reqRes.status, 201, '成員應可送出建案申請');

  await js("document.querySelector('[data-adm=\"todo\"]').click()");
  await until(() => js("!!document.querySelector('[data-project-request-pending]')"), 6000, 'pending project request');
  await shot('6-admin-todo-project-request');
  await js("document.querySelector('[data-project-req-approve]').click()");
  await until(() => js("!!document.querySelector('[data-project-requests-decided]')"), 6000, 'decided project request');

  // 3. 一般成員看不到工作區視窗的「前往管理後台」
  await login(dev.token, '/hub');
  await until(() => js("!!document.querySelector('.topbar .av-btn')"), 8000, 'dev topbar');
  await until(
    () =>
      js(`(() => {
        const item = document.querySelector('[data-av="workspaces"]');
        if (item) return true;
        const btn = document.querySelector('.topbar .av-btn');
        if (btn) {
          btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
          btn.click();
        }
        return !!document.querySelector('[data-av="workspaces"]');
      })()`),
    8000,
    'dev av workspaces',
  );
  await js("document.querySelector('[data-av=\"workspaces\"]').click()");
  await until(() => js("!!document.querySelector('.modal [data-switch-workspace]')"), 5000, 'dev workspaces modal');
  assert.equal(await js("!!document.querySelector('.modal [data-go-admin]')"), false, '一般成員不應看到前往管理後台');

  console.log('workspaces-slim-ui-test：全部通過');
} finally {
  await kit.stop();
}
