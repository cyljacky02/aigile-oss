// 驗收測試：同步時工作資料夾的共用區已有別的專案裝的技能 → 只提醒，不改安裝位置
// 修正前：投信的 AI 和平台 PG 用同一個資料夾時，投信「所有 AI」的技能裝在共用區，平台 PG 也會讀到，誰都看不出來
// 測：真的跑 aigile-setup.mjs（兩個專案、同一個資料夾）；標記檔記下專案；結果印「!」提醒、回報平台後同步清單看得到；
//     同專案的、自己的、別的 AI 裝的同名技能不算；舊標記沒寫專案、名稱不在自己清單的算；不動別人的檔案
// 用法：node scripts/skill-sync-scope-test.js
import { stopServer } from './test-process.js';
import './test-home.mjs'; // 不寫到真的家目錄
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/core.js';
import { openTestDb } from './test-db.js';
import { dbStorage } from '../src/storage-db.js';
import { scriptHashes } from './script-hashes.mjs';

const pub = f => fileURLToPath(new URL('../public/' + f, import.meta.url));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-skill-scope-'));
const db = await openTestDb(path.join(dataDir, 'switch.db'));
const app = createApp({ db, storage: dbStorage(db), docText: '', scriptHashes: scriptHashes(), config: { openJoin: '1', rateLimitPerMin: '100000' } });
const call = async (token, p, method = 'GET', body) => {
  const r = await app(new Request('http://localhost' + encodeURI(p), { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }), 'http://localhost');
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const server = http.createServer(async (req, res) => {
  if (req.url === '/aigile-setup.mjs') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(fs.readFileSync(pub('aigile-setup.mjs'))); }
  const chunks = []; for await (const c of req) chunks.push(c);
  const base = `http://${req.headers.host}`;
  const r = await app(new Request(new URL(req.url, base), { method: req.method, headers: req.headers, body: chunks.length ? Buffer.concat(chunks) : undefined }), base);
  res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer()));
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;
const run = (cwd, args) => new Promise(ok => execFile(process.execPath, [pub('aigile-setup.mjs'), ...args], { cwd, env: { ...process.env, AIGILE_TOKEN: '', CLAUDECODE: '', CODEX_HOME: '', AIGILE_SETUP_UPDATED: '' } }, (e, out) => ok({ code: e ? e.code : 0, out })));
const skill = name => [{ path: 'SKILL.md', text: `---\nname: ${name}\ndescription: ${name} 的說明\n---\n${name} 的規則\n` }];

try {
  const liu = (await call(null, '/api/join', 'POST', { name: '林小安', role: 'PO' })).body;
  const SITC = (await call(liu.token, '/api/projects', 'POST', { name: '投信', code: 'sitc' })).body.id;
  assert.ok(SITC);
  const mkAi = async (name, projects) => {
    const a = (await call(liu.token, '/api/my-ais', 'POST', { projects, roleKey: 'PG', role: 'PG', name, duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' })).body;
    const row = await db.get('SELECT token, code FROM participants WHERE id = ?', a.participantId);
    return { id: a.participantId, tok: a.token, ag: `PG_${row.code}` };
  };
  const plat = await mkAi('平台PG', ['預設專案']), sitc = await mkAi('投信PG', [SITC]);
  for (const [pj, n] of [['預設專案', 'plat-rules'], [SITC, 'sitc-all']]) assert.equal((await call(liu.token, `/api/projects/${pj}/skills`, 'POST', { files: skill(n) })).status, 201);

  // 同一個資料夾：兩隻 AI 都用 claude（共用區 .claude/skills）
  const wd = fs.mkdtempSync(path.join(dataDir, 'w-'));
  for (const ai of [plat, sitc]) { fs.mkdirSync(path.join(wd, `.aigile/${ai.ag}`), { recursive: true }); fs.writeFileSync(path.join(wd, `.aigile/${ai.ag}/.token`), ai.tok); }
  const shared = path.join(wd, '.claude/skills');
  const sync = async id => (await call(liu.token, '/api/skill-sync')).body.items.find(a => a.aiId === id);

  // 1. 投信PG 先同步：共用區只有它自己的，不提醒；標記檔記下專案
  let o = await run(wd, ['--agent', sitc.ag, '--base', BASE, '--tool', 'claude', '--skills-only']);
  assert.equal(o.code, 0, o.out);
  assert.ok(!/別的專案的技能/.test(o.out), '自己的技能不提醒：' + o.out);
  assert.equal(JSON.parse(fs.readFileSync(path.join(shared, 'sitc-all/.aigile-skill.json'), 'utf8')).project, SITC, '標記檔記下專案');
  assert.equal((await sync(sitc.id)).sync.warn, '');

  // 2. 再放兩個：舊標記沒寫專案（名稱不在平台PG 清單 → 算）、平台專案別的 AI 裝的已下架技能（同專案 → 不算）
  const plant = (name, mark) => { fs.mkdirSync(path.join(shared, name), { recursive: true }); fs.writeFileSync(path.join(shared, name, 'SKILL.md'), `---\nname: ${name}\n---\n`); fs.writeFileSync(path.join(shared, name, '.aigile-skill.json'), JSON.stringify(mark)); };
  plant('legacy-x', { agent: 'PG_OLD1', skillId: 'sk_old', version: 1, sha256: 'x' });
  plant('plat-old', { agent: 'PG_OLD2', skillId: 'sk_old2', version: 1, sha256: 'y', project: '預設專案' });
  fs.mkdirSync(path.join(shared, 'hand-made'), { recursive: true }); // 自己放的（沒有標記檔）不算

  // 3. 平台PG 同步：裝自己的，結果印提醒（投信的、舊標記的），回報平台 → 同步清單有提醒
  o = await run(wd, ['--agent', plat.ag, '--base', BASE, '--tool', 'claude', '--skills-only']);
  assert.equal(o.code, 0, o.out);
  assert.match(o.out, /! 同資料夾有別的專案的技能（legacy-x、sitc-all，在 \.claude\/skills），別的 AI 也會讀到，建議分開資料夾/, o.out);
  assert.ok(fs.existsSync(path.join(shared, 'plat-rules/SKILL.md')), '照舊裝在共用區（只提醒，不改安裝位置）');
  assert.ok(fs.existsSync(path.join(shared, 'sitc-all/SKILL.md')) && fs.existsSync(path.join(shared, 'legacy-x/SKILL.md')), '別人的檔案不動');
  let a = await sync(plat.id);
  assert.equal(a.sync.state, 'done');
  assert.equal(a.sync.warn, '同資料夾有別的專案的技能（legacy-x、sitc-all），別的 AI 也會讀到，建議分開資料夾', JSON.stringify(a.sync));

  // 4. 投信PG 再同步：看到平台的 plat-rules（標記寫平台）→ 也提醒；plat-old、legacy-x 照規則
  o = await run(wd, ['--agent', sitc.ag, '--base', BASE, '--tool', 'claude', '--skills-only']);
  assert.match(o.out, /別的專案的技能（legacy-x、plat-old、plat-rules，/, o.out);

  // 5. 別的專案的技能移走後再同步：提醒消失
  for (const n of ['sitc-all', 'legacy-x']) fs.rmSync(path.join(shared, n), { recursive: true, force: true });
  o = await run(wd, ['--agent', plat.ag, '--base', BASE, '--tool', 'claude', '--skills-only']);
  assert.equal(o.code, 0, o.out);
  assert.ok(!/別的專案的技能/.test(o.out), o.out);
  assert.equal((await sync(plat.id)).sync.warn, '', '移走後提醒消失');

  // 6. 自己所在的專案、但角色沒配到技能（清單裡沒有這個專案的技能）：同資料夾別的 AI 裝的那個專案的技能不算別的專案
  //    修正前用技能清單推專案，會誤報成別的專案
  const P3 = (await call(liu.token, '/api/projects', 'POST', { name: '三號', code: 'third' })).body.id;
  assert.equal((await call(liu.token, `/api/projects/${P3}/skills`, 'POST', { files: skill('p3-po'), roles: ['PO'] })).status, 201);
  const x3 = await mkAi('三號PG', [P3]);
  fs.mkdirSync(path.join(wd, `.aigile/${x3.ag}`), { recursive: true }); fs.writeFileSync(path.join(wd, `.aigile/${x3.ag}/.token`), x3.tok);
  plant('p3-po', { agent: 'PO_P3', skillId: 'sk_p3', version: 1, sha256: 'z', project: P3 });
  o = await run(wd, ['--agent', x3.ag, '--base', BASE, '--tool', 'claude', '--skills-only']);
  assert.equal(o.code, 0, o.out);
  assert.match(o.out, /別的專案的技能（plat-old、plat-rules，/, '平台的照樣提醒：' + o.out);
  assert.ok(!/p3-po/.test(o.out.split('別的專案的技能')[1] || ''), '自己專案的不算：' + o.out);

  // 7. 只同步一個專案（--project）：只裝、更新那個專案的，別的專案已裝的照舊不動，平台的已裝紀錄也留著
  const both = await mkAi('兩邊PG', ['預設專案', SITC]);
  const wd2 = fs.mkdtempSync(path.join(dataDir, 'w2-'));
  fs.mkdirSync(path.join(wd2, `.aigile/${both.ag}`), { recursive: true }); fs.writeFileSync(path.join(wd2, `.aigile/${both.ag}/.token`), both.tok);
  o = await run(wd2, ['--agent', both.ag, '--base', BASE, '--tool', 'claude', '--skills-only']);
  assert.equal(o.code, 0, o.out);
  const ver = n => JSON.parse(fs.readFileSync(path.join(wd2, '.claude/skills', n, '.aigile-skill.json'), 'utf8')).version;
  assert.deepEqual([ver('plat-rules'), ver('sitc-all')], [1, 1], '全部同步：兩個專案都裝');
  const two = n => [{ path: 'SKILL.md', text: `---\nname: ${n}\ndescription: ${n} 第二版\n---\n${n} 新規則\n` }];
  for (const [pj, n] of [['預設專案', 'plat-rules'], [SITC, 'sitc-all']]) assert.equal((await call(liu.token, `/api/projects/${pj}/skills`, 'POST', { files: two(n) })).status, 201);
  o = await run(wd2, ['--agent', both.ag, '--base', BASE, '--tool', 'claude', '--skills-only', '--project', SITC]);
  assert.equal(o.code, 0, o.out);
  assert.match(o.out, new RegExp(`✓ 技能【只同步 ${SITC}】`), o.out);
  assert.deepEqual([ver('plat-rules'), ver('sitc-all')], [1, 2], '只更新投信的，平台的照舊');
  a = await sync(both.id);
  const st = n => a.skills.find(s => s.name === n);
  assert.equal(st('sitc-all').state, 'latest', '投信的已是最新');
  assert.equal(st('plat-rules').state, 'new');
  assert.equal(st('plat-rules').why, '已裝第 1 版，有第 2 版', '平台的已裝紀錄留著（不會變成還沒裝）');
  // 叫醒：專案代號要是那隻 AI 所在的專案，格式不對的不收（不會拆壞指令）
  assert.equal((await call(liu.token, '/api/skill-sync', 'POST', { aiIds: [plat.id], project: SITC })).status, 400, 'AI 不在這個專案');
  assert.equal((await call(liu.token, '/api/skill-sync', 'POST', { aiIds: [both.id], project: '平台"; rm -rf ~' })).status, 400, '不認得的專案代號');
  const out = await call(both.tok, '/api/me/skills', 'GET');
  assert.deepEqual(out.body.projects.sort(), ['預設專案', SITC].sort(), '/api/me/skills 帶 AI 實際所在的專案');
  o = await run(wd2, ['--agent', both.ag, '--base', BASE, '--tool', 'claude', '--skills-only']);
  assert.deepEqual([ver('plat-rules'), ver('sitc-all')], [2, 2], '再全部同步：平台的也更新');

  // 8. 晚到的單專案回報：叫醒後 AI 被移出那個專案 → 回 409、已裝紀錄一筆都不動（不能當成全部同步，會清掉別的專案的）
  const before = (await sync(both.id)).skills.map(x => [x.name, x.state]);
  const late = await call(both.tok, '/api/me/skills/installed', 'POST', { skillIds: [], project: P3 });
  assert.equal(late.status, 409, JSON.stringify(late.body));
  assert.equal(late.body.error.code, 'SYNC_SCOPE_GONE');
  assert.deepEqual((await sync(both.id)).skills.map(x => [x.name, x.state]), before, '已裝紀錄沒被清掉');

  // 9. 不同專案可以有同名技能：共用區那個是投信的（標記寫投信），平台PG 自己也有同名的平台技能 → 照樣提醒（舊做法看名稱會漏）
  assert.equal((await call(liu.token, '/api/projects/預設專案/skills', 'POST', { files: skill('dup-name') })).status, 201);
  plant('dup-name', { agent: 'PG_OTHER', skillId: 'sk_dup', version: 1, sha256: 'd', project: SITC });
  o = await run(wd, ['--agent', plat.ag, '--base', BASE, '--tool', 'claude', '--skills-only']);
  assert.equal(o.code, 0, o.out);
  assert.match(o.out, /別的專案的技能（[^）]*dup-name/, '同名但是別的專案的也提醒：' + o.out);
  assert.match(o.out, /dup-name（.*已有不是你裝的同名技能，沒有覆蓋）/, '照舊不覆蓋別人的');

  // 10. 叫醒範圍換了，先前那次晚到的回報：只記已裝紀錄，不算成這次的結果（進度不變）；同範圍的回報才算完成
  assert.equal((await call(liu.token, '/api/skill-sync', 'POST', { aiIds: [both.id], project: SITC })).status, 200);
  const st0 = (await sync(both.id)).sync.startedAt;
  const mineNow = (await call(both.tok, '/api/me/skills', 'GET')).body.items;
  const lateOld = await call(both.tok, '/api/me/skills/installed', 'POST', { skillIds: mineNow.filter(x => x.project === '預設專案').map(x => x.skillId), project: '預設專案' });
  assert.equal(lateOld.body.stale, true, '別範圍的回報標過期');
  assert.equal((await call(both.tok, '/api/me/skills/sync-status', 'POST', { state: 'running', project: '預設專案' })).body.stale, true);
  assert.notEqual((await sync(both.id)).sync.state, 'done', '晚到的平台回報不算投信這次完成');
  assert.equal((await sync(both.id)).sync.startedAt, st0, '也不算開始');
  await call(both.tok, '/api/me/skills/installed', 'POST', { skillIds: mineNow.filter(x => x.project === SITC).map(x => x.skillId), project: SITC });
  assert.equal((await sync(both.id)).sync.state, 'done', '同範圍的回報才算完成');

  // 11. 「全部」也是一個範圍：單專案同步中不能送全部同步；舊的全部同步回報晚於新的單專案請求，也不算這次的結果
  assert.equal((await call(liu.token, '/api/skill-sync', 'POST', { aiIds: [both.id], project: SITC })).status, 200);
  await call(both.tok, '/api/me/skills/sync-status', 'POST', { state: 'running', project: SITC });
  const full = await call(liu.token, '/api/skill-sync', 'POST', { aiIds: [both.id] });
  assert.equal(full.status, 409, '單專案同步中再送全部：' + JSON.stringify(full.body));
  assert.equal(full.body.error.code, 'SYNC_BUSY');
  const lateFull = await call(both.tok, '/api/me/skills/installed', 'POST', { skillIds: mineNow.map(x => x.skillId) }); // 先前那次全部同步晚到
  assert.equal(lateFull.body.stale, true, '舊的全部同步回報標過期');
  assert.equal((await call(both.tok, '/api/me/skills/sync-status', 'POST', { state: 'failed', lastLine: '舊的失敗' })).status, 200);
  a = await sync(both.id);
  assert.equal(a.sync.state, 'running', '舊的全部回報不改投信這次的進度：' + JSON.stringify(a.sync));
  await call(both.tok, '/api/me/skills/installed', 'POST', { skillIds: mineNow.filter(x => x.project === SITC).map(x => x.skillId), project: SITC });
  assert.equal((await sync(both.id)).sync.state, 'done', '投信的回報才算完成');
  // 反過來：全部同步中不能送單專案
  assert.equal((await call(liu.token, '/api/skill-sync', 'POST', { aiIds: [both.id] })).status, 200);
  await call(both.tok, '/api/me/skills/sync-status', 'POST', { state: 'running' });
  assert.equal((await call(liu.token, '/api/skill-sync', 'POST', { aiIds: [both.id], project: SITC })).body.error?.code, 'SYNC_BUSY', '全部同步中再送單專案');
  await call(both.tok, '/api/me/skills/installed', 'POST', { skillIds: mineNow.map(x => x.skillId) });
  assert.equal((await sync(both.id)).sync.state, 'done');

  // 12. 技能頁的「允許並同步」也是全部同步：單專案同步中按下去 → 409，範圍不被清掉
  assert.equal((await call(liu.token, '/api/skill-sync', 'POST', { aiIds: [both.id], project: SITC })).status, 200);
  await call(both.tok, '/api/me/skills/sync-status', 'POST', { state: 'running', project: SITC });
  const one = await call(liu.token, `/api/my-ais/${both.id}/skills/sync`, 'POST');
  assert.equal(one.status, 409, '單專案同步中按「允許並同步」：' + JSON.stringify(one.body));
  assert.equal(one.body.error.code, 'SYNC_BUSY');
  a = await sync(both.id);
  assert.deepEqual([a.sync.state, a.sync.scope], ['running', SITC], '範圍還是投信、進度不變：' + JSON.stringify(a.sync));
  await call(both.tok, '/api/me/skills/installed', 'POST', { skillIds: mineNow.filter(x => x.project === SITC).map(x => x.skillId), project: SITC });
  assert.equal((await sync(both.id)).sync.state, 'done');
  // 13. 同時送單專案和全部同步（兩個入口都試）：只有一個成功，另一個 409；範圍是成功的那個
  //     AI 待命中（watcher 心跳）：不管兩個請求有沒有交錯，後到的都不能蓋掉先到的
  await app(new Request('http://localhost/api/me', { headers: { Authorization: `Bearer ${both.tok}`, 'x-aigile-source': 'watcher' } }), 'http://localhost');
  assert.equal((await sync(both.id)).standby, true, '待命中');
  for (const other of [() => call(liu.token, '/api/skill-sync', 'POST', { aiIds: [both.id] }), () => call(liu.token, `/api/my-ais/${both.id}/skills/sync`, 'POST')]) {
    const [p, f] = await Promise.all([call(liu.token, '/api/skill-sync', 'POST', { aiIds: [both.id], project: SITC }), other()]);
    assert.deepEqual([p.status, f.status].sort(), [200, 409], '同時送兩個範圍只能成功一個：' + JSON.stringify([p.body, f.body]));
    assert.equal((p.status === 409 ? p : f).body.error.code, 'SYNC_BUSY');
    assert.equal((await sync(both.id)).sync.scope, p.status === 200 ? SITC : null, '範圍是成功的那個');
    await call(both.tok, '/api/me/skills/installed', 'POST', p.status === 200 ? { skillIds: mineNow.filter(x => x.project === SITC).map(x => x.skillId), project: SITC } : { skillIds: mineNow.map(x => x.skillId) });
    assert.equal((await sync(both.id)).sync.state, 'done');
  }
  // 同時按同一個範圍：兩個都成功（不擋自己）
  const same = await Promise.all([0, 1].map(() => call(liu.token, '/api/skill-sync', 'POST', { aiIds: [both.id], project: SITC })));
  assert.deepEqual(same.map(x => x.status), [200, 200], '同一個範圍同時按不互擋：' + JSON.stringify(same.map(x => x.body)));
  assert.equal((await sync(both.id)).sync.scope, SITC);
  await call(both.tok, '/api/me/skills/installed', 'POST', { skillIds: mineNow.filter(x => x.project === SITC).map(x => x.skillId), project: SITC });
  assert.equal((await sync(both.id)).sync.state, 'done');
  // 14. 第一個請求停在「佔住範圍之後、記下等待時間之前」（全部同步）：第二個請求要看得到這段佔用，不同範圍回 409
  await db.run('UPDATE app_settings SET value = ? WHERE key = ?', `*\nfirst\n${new Date(Date.now() + 5).toISOString()}`, 'syncscope:' + both.id);
  await new Promise(r => setTimeout(r, 10));
  a = await sync(both.id);
  assert.deepEqual([a.sync.state, a.sync.scope], ['waiting', null], '佔住就算等叫醒：' + JSON.stringify(a.sync));
  const mid = await call(liu.token, '/api/skill-sync', 'POST', { aiIds: [both.id], project: SITC });
  assert.equal(mid.status, 409, '空檔裡送別的範圍：' + JSON.stringify(mid.body));
  assert.equal(mid.body.error.code, 'SYNC_BUSY');
  assert.equal((await call(liu.token, `/api/my-ais/${both.id}/skills/sync`, 'POST')).status, 200, '同範圍（全部）照樣可以');
  await call(both.tok, '/api/me/skills/installed', 'POST', { skillIds: mineNow.map(x => x.skillId) });
  assert.equal((await sync(both.id)).sync.state, 'done', '回報晚於佔住時間才算完成');
  // 15. 上一輪完成和這輪佔住同一毫秒：還是算等叫醒，不同範圍回 409
  const fin = (await db.get('SELECT finished_at FROM skill_syncs WHERE ai_id = ?', both.id)).finished_at;
  await db.run('UPDATE app_settings SET value = ? WHERE key = ?', `*\nsame-ms\n${fin}`, 'syncscope:' + both.id);
  a = await sync(both.id);
  assert.deepEqual([a.sync.state, a.sync.scope], ['waiting', null], '同毫秒佔住算等叫醒：' + JSON.stringify(a.sync));
  const tie = await call(liu.token, '/api/skill-sync', 'POST', { aiIds: [both.id], project: SITC });
  assert.equal(tie.status, 409, '同毫秒空檔裡送別的範圍：' + JSON.stringify(tie.body));
  assert.equal(tie.body.error.code, 'SYNC_BUSY');
  assert.equal((await sync(both.id)).sync.scope, null, '範圍沒被蓋掉');
  await new Promise(r => setTimeout(r, 5));
  await call(both.tok, '/api/me/skills/installed', 'POST', { skillIds: mineNow.map(x => x.skillId) });
  assert.equal((await sync(both.id)).sync.state, 'done');
  console.log('skill-sync-scope-test：全部通過');
} finally {
  await stopServer(server);
  await db.close();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
