// PLAT-791 整合測試：用平台上已接好的 AI 產生自訂配色（不靠雲端 AI 連線）
// 驗證：
// 1. 無自有 AI 且無雲端 AI：aiThemeReady=false, hasOwnAi=false, hasCloudAi=false
// 2. 接上自有 AI（一隻在線、一隻不在線）：不靠雲端 AI 即可 aiThemeReady=true，在線排前面
// 3. 人類發起設計任務 -> 寫入私訊叫醒 AI、記住上次選的 AI、第二件被 409 JOB_IN_PROGRESS 擋下
// 4. AI 透過 MCP 工具 aigile_theme_design op=read 讀取 -> 任務狀態自動進入 received
// 5. AI 送缺鍵配色 -> 400 INVALID_THEME_FORMAT 且任務進 error 帶缺漏清單
// 6. 人類重送 -> AI 送低對比完整配色 -> 自動微調對比度 >= 4.5:1 + adjustedDetails + status=done
// 7. 換一隻 AI（replaceJobId）或取消 -> 舊 AI 遲交被 409 JOB_CLOSED 忽略
// 8. 儲存套用成功，重讀維持自訂風格
// 用法：node scripts/theme-ai-791-test.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createApp } from '../src/core.js';
import { openTestDb } from './test-db.js';
import { dbStorage } from '../src/storage-db.js';
import { memStorage } from '../src/storage-memory.js';
import { testToken } from './test-token.js';
import { contrastRatio } from '../src/theme-ai.js';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-791-'));
const db = await openTestDb(path.join(dataDir, 'switch.db'));
const app = createApp({
  db,
  storage: dbStorage(db),
  docStorage: memStorage(),
  docText: '',
  config: { openJoin: '1', rateLimitPerMin: '100000', teamCacheMs: '0', peopleCheckMs: '1' },
});

const call = async (token, p, method = 'GET', body) => {
  const r = await app(
    new Request('http://localhost' + p, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
    'http://localhost',
  );
  const t = await r.text();
  let b;
  try {
    b = JSON.parse(t);
  } catch {
    b = t;
  }
  return { status: r.status, body: b };
};

let rid = 0;
const mcpTool = async (token, name, args) => {
  const r = await call(token, '/api/mcp', 'POST', {
    jsonrpc: '2.0',
    id: ++rid,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  const text = r.body.result.content[0].text;
  return r.body.result.isError ? { isError: true, text } : JSON.parse(text);
};

const FULL_LIGHT_LOW_CONTRAST = {
  '--bg': '#eef5f0',
  '--surface': '#ffffff',
  '--surface-2': '#e4efe7',
  '--border': '#c5dacb',
  '--text': '#14261c',
  '--muted': '#a8c2b3', // 故意低對比，驗證自動微調 + adjustedDetails
  '--primary': '#1f6f4a',
  '--primary-text': '#89c4a7', // 故意低對比
  '--human-bg': '#dcfce7',
  '--human-text': '#166534',
  '--human-border': '#bbf7d0',
  '--mention': '#166534',
  '--quote-bg': '#f1ead2',
  '--sb-bg': '#153224',
  '--sb-card': '#1c4230',
  '--sb-line': '#24523c',
  '--sb-text': '#ecf7f0',
  '--sb-muted': '#a7cbb7',
  '--sb-active': '#6ee7b7',
  '--sb-bar': '#34d399',
};

const FULL_DARK = {
  '--bg': '#0c1611',
  '--surface': '#13221a',
  '--surface-2': '#1b2f24',
  '--border': '#294435',
  '--text': '#e6f4ec',
  '--muted': '#9ec0ad',
  '--primary': '#34d399',
  '--primary-text': '#06281a',
  '--human-bg': '#123524',
  '--human-text': '#86efac',
  '--human-border': '#1e5238',
  '--mention': '#6ee7b7',
  '--quote-bg': '#222b1e',
  '--sb-bg': '#09110d',
  '--sb-card': '#112018',
  '--sb-line': '#1d3427',
  '--sb-text': '#e6f4ec',
  '--sb-muted': '#9ec0ad',
  '--sb-active': '#6ee7b7',
  '--sb-bar': '#34d399',
};

try {
  // 1. 建立真人帳號（未設定雲端 AI、無自有 AI）
  const human = (await call(null, '/api/join', 'POST', { name: '小美', role: 'UX' })).body;
  assert.ok(human.token);

  let me = (await call(human.token, '/api/me')).body;
  assert.equal(me.prefs.aiThemeReady, false);
  assert.equal(me.prefs.hasOwnAi, false);
  assert.equal(me.prefs.hasCloudAi, false);

  // 2. 接上三隻 AI：A 在線（較新）、B 在線（較舊）、C 不在線
  const mkAi = async (name, roleKey = 'PG') => {
    const r = await call(human.token, '/api/my-ais', 'POST', {
      projects: ['預設專案'],
      roleKey,
      role: roleKey,
      name,
      duties: '寫程式與設計',
      style: '簡潔',
      autonomy: '高',
      mustConfirm: '部署',
      handoff: '回報',
    });
    assert.equal(r.status, 201);
    const id = r.body.participantId;
    const tok = await testToken(db, id);
    return { id, tok, name };
  };

  const aiA = await mkAi('小綠設計', 'UX');
  const aiB = await mkAi('阿藍助手', 'PG');
  const aiC = await mkAi('離線助手', 'QA');

  const now = Date.now();
  await call(aiB.tok, '/api/me');
  await call(aiA.tok, '/api/me');
  await db.run('UPDATE participants SET last_seen_at = ?, standby_at = ? WHERE id = ?', now - 10_000, now - 10_000, aiA.id);
  await db.run('UPDATE participants SET last_seen_at = ?, standby_at = ? WHERE id = ?', now - 120_000, now - 120_000, aiB.id);
  await db.run('UPDATE participants SET last_seen_at = ?, standby_at = 0 WHERE id = ?', now - 7_200_000, aiC.id);
  await new Promise(r => setTimeout(r, 15));

  // 不靠雲端 AI，aiThemeReady 立即為 true
  me = (await call(human.token, '/api/me')).body;
  assert.equal(me.prefs.aiThemeReady, true);
  assert.equal(me.prefs.hasOwnAi, true);
  assert.equal(me.prefs.hasCloudAi, false);

  const meta = (await call(human.token, '/api/me/custom-styles')).body;
  assert.equal(meta.ais.length, 3);
  assert.equal(meta.ais[0].id, aiA.id, '最近在線的 AI 排第一');
  assert.equal(meta.ais[0].online, true);
  assert.equal(meta.ais[1].id, aiB.id);
  assert.equal(meta.ais[1].online, true);
  assert.equal(meta.ais[2].id, aiC.id);
  assert.equal(meta.ais[2].online, false);

  // 選離線 AI 應被 409 AI_OFFLINE 擋下
  const offlineRes = await call(human.token, '/api/me/custom-styles/generate', 'POST', {
    prompt: '森林系淺綠護眼',
    aiId: aiC.id,
  });
  assert.equal(offlineRes.status, 409);
  assert.equal(offlineRes.body.error.code, 'AI_OFFLINE');

  // 3. 派工給 aiA -> 檢查回傳、DM 叫醒、並確認不能同時再開第二件
  const gen1 = await call(human.token, '/api/me/custom-styles/generate', 'POST', {
    prompt: '森林系淺綠護眼，側欄深綠',
    aiId: aiA.id,
  });
  assert.equal(gen1.status, 200);
  assert.equal(gen1.body.mode, 'ai');
  assert.equal(gen1.body.job.status, 'sent');
  assert.equal(gen1.body.job.aiId, aiA.id);
  const jobId1 = gen1.body.job.jobId;

  // DM 應已寫入
  const dms = (await call(aiA.tok, '/api/dm')).body;
  assert.ok(dms.items.some(d => d.text.includes('[風格設計]') && d.text.includes(jobId1)), 'DM 已送出並含任務 ID');

  // 進行中不能再開第二件
  const dup = await call(human.token, '/api/me/custom-styles/generate', 'POST', {
    prompt: '另一套風格',
    aiId: aiB.id,
  });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.error.code, 'JOB_IN_PROGRESS');
  assert.equal(dup.body.error.job.jobId, jobId1);

  // 4. AI 透過 MCP aigile_theme_design op=read 讀取 -> 任務進入 received
  const readRes = await mcpTool(aiA.tok, 'aigile_theme_design', { op: 'read' });
  assert.equal(readRes.job.jobId, jobId1);
  assert.equal(readRes.job.prompt, '森林系淺綠護眼，側欄深綠');
  assert.equal(readRes.spec.requiredVars.length, 20);
  // 每個變數都寫用途；--sb-active 是文字色，範例不能是淺底色
  for (const v of readRes.spec.requiredVars) assert.ok(readRes.spec.varUsage[v], `${v} 沒有用途說明`);
  assert.match(readRes.spec.varUsage['--sb-active'], /文字色/);
  assert.match(readRes.spec.contrastRule, /--sb-active 對 --sb-bg/);
  for (const mode of ['light', 'dark']) {
    const ex = readRes.spec.submitExample[mode];
    assert.ok(contrastRatio(ex['--sb-active'], ex['--sb-bg']) >= 4.5, `範例 ${mode} 的 --sb-active 要是看得到的文字色`);
  }

  const pollReceived = (await call(human.token, `/api/me/custom-styles/job?jobId=${jobId1}`)).body;
  assert.equal(pollReceived.job.status, 'received');
  assert.ok(pollReceived.job.receivedAt);
  assert.equal(pollReceived.job.aiOnline, true);

  // 5. AI 提交缺漏配色 -> 400 + job 進 error
  const badSubmit = await mcpTool(aiA.tok, 'aigile_theme_design', {
    op: 'submit',
    jobId: jobId1,
    name: '殘缺風',
    light: { '--bg': '#ffffff' },
    dark: { '--bg': 'not-a-hex' },
  });
  assert.equal(badSubmit.isError, true);
  assert.match(badSubmit.text, /INVALID_THEME_FORMAT/);

  const pollErr = (await call(human.token, `/api/me/custom-styles/job?jobId=${jobId1}`)).body;
  assert.equal(pollErr.job.status, 'error');
  assert.equal(pollErr.job.error.code, 'INVALID_THEME_FORMAT');
  assert.ok(pollErr.job.error.missing.length > 0);

  // 6. 重新派工給 aiA -> 提交低對比完整配色 -> 自動微調對比度 >= 4.5:1
  const gen2 = await call(human.token, '/api/me/custom-styles/generate', 'POST', {
    prompt: '森林系淺綠護眼，側欄深綠',
    aiId: aiA.id,
  });
  assert.equal(gen2.status, 200);
  const jobId2 = gen2.body.job.jobId;

  const okSubmit = await mcpTool(aiA.tok, 'aigile_theme_design', {
    op: 'submit',
    jobId: jobId2,
    name: '森林晨霧',
    description: '柔和鼠尾草綠搭配深森側欄',
    radius: '12px',
    light: FULL_LIGHT_LOW_CONTRAST,
    dark: FULL_DARK,
  });
  assert.equal(okSubmit.ok, true);
  assert.equal(okSubmit.adjusted, true);
  assert.equal(okSubmit.passed, true);
  assert.ok(okSubmit.adjustedDetails.length >= 2, '回傳具體微調項目');

  const pollDone = (await call(human.token, `/api/me/custom-styles/job?jobId=${jobId2}`)).body;
  assert.equal(pollDone.job.status, 'done');
  assert.equal(pollDone.job.result.name, '森林晨霧');
  assert.equal(pollDone.job.result.byAiName, '小綠設計');
  assert.ok(pollDone.job.result.contrast.muted >= 4.5);
  assert.ok(pollDone.job.result.contrast.primary >= 4.5);

  // 6b. 「十萬伏特」——側欄選中字用黃色放在淺底上，會被自動調深（原本檢查漏掉）
  const genY = await call(human.token, '/api/me/custom-styles/generate', 'POST', {
    prompt: '皮卡丘十萬伏特',
    aiId: aiA.id,
  });
  assert.equal(genY.status, 200);
  const yellowLight = {
    ...FULL_LIGHT_LOW_CONTRAST,
    '--muted': '#5b6475',
    '--primary-text': '#ffffff',
    '--sb-bg': '#fff8d6',
    '--sb-card': '#ffffff',
    '--sb-text': '#fef08a', // 側欄文字太淺
    '--sb-active': '#facc15', // 黃色選中字
    '--primary': '#facc15', // 主色黃色當文字放在白卡片上
  };
  const yellowSubmit = await mcpTool(aiA.tok, 'aigile_theme_design', {
    op: 'submit',
    jobId: genY.body.job.jobId,
    name: '十萬伏特',
    description: '黃色系',
    radius: '12px',
    light: yellowLight,
    dark: FULL_DARK,
  });
  assert.equal(yellowSubmit.ok, true);
  assert.equal(yellowSubmit.adjusted, true);
  assert.equal(yellowSubmit.passed, true);
  const slots = yellowSubmit.adjustedDetails.map(d => d.slot);
  for (const slot of ['sbActive', 'sbText', 'primaryOnSurface']) assert.ok(slots.includes(slot), `${slot} 該被調整`);
  const yRes = (await call(human.token, `/api/me/custom-styles/job?jobId=${genY.body.job.jobId}`)).body.job.result;
  for (const mode of ['light', 'dark']) {
    const t = yRes[mode];
    assert.ok(contrastRatio(t['--sb-active'], t['--sb-bg']) >= 4.5);
    assert.ok(contrastRatio(t['--sb-active'], t['--sb-card']) >= 4.5);
    assert.ok(contrastRatio(t['--sb-text'], t['--sb-bg']) >= 4.5);
    assert.ok(contrastRatio(t['--primary'], t['--surface']) >= 4.5);
    assert.ok(contrastRatio(t['--primary-text'], t['--primary']) >= 4.5);
  }
  assert.ok(yRes.contrast.sbActive >= 4.5 && yRes.contrast.sbText >= 4.5 && yRes.contrast.primaryOnSurface >= 4.5);

  // 7. 換一隻 AI（replaceJobId）：舊 AI 遲交必須被忽略
  const gen3 = await call(human.token, '/api/me/custom-styles/generate', 'POST', {
    prompt: '深夜海軍藍',
    aiId: aiA.id,
  });
  const jobId3 = gen3.body.job.jobId;

  const switched = await call(human.token, '/api/me/custom-styles/generate', 'POST', {
    prompt: '深夜海軍藍',
    aiId: aiB.id,
    replaceJobId: jobId3,
  });
  assert.equal(switched.status, 200);
  const jobId4 = switched.body.job.jobId;
  assert.equal(switched.body.job.aiId, aiB.id);

  // 舊 AI 遲交 -> 409 JOB_CLOSED
  const lateSubmit = await call(aiA.tok, `/api/theme-jobs/${jobId3}/submit`, 'POST', {
    name: '舊版遲交',
    light: FULL_LIGHT_LOW_CONTRAST,
    dark: FULL_DARK,
  });
  assert.equal(lateSubmit.status, 409);
  assert.equal(lateSubmit.body.error.code, 'JOB_CLOSED');

  // 新 AI 交回成功
  const newSubmit = await mcpTool(aiB.tok, 'aigile_theme_design', {
    op: 'submit',
    jobId: jobId4,
    name: '深夜藍調',
    description: '沉穩海軍藍配色',
    radius: '10px',
    light: FULL_LIGHT_LOW_CONTRAST,
    dark: FULL_DARK,
  });
  assert.equal(newSubmit.ok, true);

  // 8. 儲存套用並確認記住 lastThemeAiId
  const saved = await call(human.token, '/api/me/custom-styles', 'POST', {
    name: '森林晨霧',
    description: '柔和鼠尾草綠搭配深森側欄',
    light: pollDone.job.result.light,
    dark: pollDone.job.result.dark,
    radius: pollDone.job.result.radius,
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.prefs.customStyles.length, 1);
  assert.equal(saved.body.prefs.lastThemeAiId, aiB.id);

  // 9. 取消任務後，AI 再送出也會被拒絕
  const gen5 = await call(human.token, '/api/me/custom-styles/generate', 'POST', {
    prompt: '暖秋奶茶',
    aiId: aiB.id,
  });
  const jobId5 = gen5.body.job.jobId;
  const cancelRes = await call(human.token, '/api/me/custom-styles/job/cancel', 'POST', { jobId: jobId5 });
  assert.equal(cancelRes.status, 200);
  const afterCancelSubmit = await call(aiB.tok, `/api/theme-jobs/${jobId5}/submit`, 'POST', {
    name: '已取消',
    light: FULL_LIGHT_LOW_CONTRAST,
    dark: FULL_DARK,
  });
  assert.equal(afterCancelSubmit.status, 409);
  assert.equal(afterCancelSubmit.body.error.code, 'JOB_CLOSED');

  console.log('theme-ai-791-test: all assertions passed');
} finally {
  await db.close?.();
  // Windows 上 SQLite 檔案鎖可能晚一點才放：清不掉暫存不算測試失敗
  try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
}
