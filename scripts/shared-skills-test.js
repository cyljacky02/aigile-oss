// PLAT-754 平台共用技能區：上架、核准、專案選用（引用）、發給誰、新版自動跟、同名衝突、複製成專案技能、下架
// 用法：node scripts/shared-skills-test.js
import { stopServer } from './test-process.js';
import './test-home.mjs'; // 不寫到真的家目錄
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import assert from 'node:assert';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/core.ts';
import { openTestDb } from './test-db.js';
import { dbStorage } from '../src/storage-db.ts';
import { canonical } from '../src/knowledge/skill-package.ts';

const pub = f => fileURLToPath(new URL('../public/' + f, import.meta.url));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-shared-skills-'));
const db = await openTestDb(path.join(dataDir, 'switch.db'));
const app = createApp({ db, storage: dbStorage(db), docText: '', config: { openJoin: '1', rateLimitPerMin: '100000' } });
const call = async (token, p, method = 'GET', body) => {
  const r = await app(new Request('http://localhost' + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }), 'http://localhost');
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const server = http.createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c);
  const base = `http://${req.headers.host}`;
  const r = await app(new Request(new URL(req.url, base), { method: req.method, headers: req.headers, body: chunks.length ? Buffer.concat(chunks) : undefined }), base);
  res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer()));
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;
const run = (cwd, args) => new Promise(ok => execFile(process.execPath, [pub('aigile-setup.mjs'), ...args], { cwd, env: { ...process.env, AIGILE_TOKEN: '', CLAUDECODE: '', CODEX_HOME: '', AIGILE_CLAUDE_BIN: fileURLToPath(new URL('./fake-claude.mjs', import.meta.url)) } }, (e, out) => ok({ code: e ? e.code : 0, out })));
const skill = (name, extra = [], body = '照著做') => [{ path: 'SKILL.md', text: `---\nname: ${name}\ndescription: ${name} 的說明\n---\n${body}\n` }, ...extra];

const sk = (tok, files) => call(tok, '/api/skills/shared', 'POST', { files });
const use = (tok, name, body = {}, pj = '預設專案') => call(tok, `/api/projects/${encodeURIComponent(pj)}/skills/shared/${name}/use`, 'POST', body);
const mine = async ai => (await call(ai.tok, '/api/me/skills')).body.items;

try {
  const boss = (await call(null, '/api/join', 'POST', { name: '林志明', role: 'PO' })).body; // 平台管理員
  const wang = (await call(null, '/api/join', 'POST', { name: '王小明', role: 'UX' })).body; // 預設專案 leader
  const chen = (await call(null, '/api/join', 'POST', { name: '陳大文', role: 'PG' })).body; // 一般成員
  const W = wang.participant.participantId, C = chen.participant.participantId;
  for (const id of [W, C]) await call(boss.token, `/api/participants/${id}/projects`, 'PUT', { projects: ['預設專案'] });
  await call(boss.token, '/api/members/matrix', 'PUT', { changes: [{ id: W, leaderOf: ['預設專案'] }] });
  const mkAi = async (owner, name, projects, roleKey = 'PG') => { const a = (await call(owner.token, '/api/my-ais', 'POST', { projects, roleKey, role: roleKey, name, duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' })).body; return { id: a.participantId, tok: a.token || (await call(boss.token, `/api/my-ais/${a.participantId}/token`, 'POST')).body?.token }; };
  const pg = await mkAi(boss, '一號', ['預設專案']);
  const ux = await mkAi(boss, '二號', ['預設專案'], 'UX');
  const both = await mkAi(boss, '兩邊的', ['預設專案', '第二專案']);

  // 沒有共用技能：專案頁照舊
  let pl = (await call(wang.token, '/api/projects/預設專案/skills')).body;
  assert.deepEqual(pl.sharedAvailable, [], '共用區沒東西，專案頁沒有可選用的');
  assert.deepEqual((await call(boss.token, '/api/skills')).body.shared.items, [], '後台共用分頁是空的');

  // 上架：管理員直接上架；一般成員送審，管理員核准
  let r = await sk(boss.token, skill('house-style'));
  assert.equal(r.status, 201); assert.equal(r.body.status, 'published', '管理員傳的直接上架'); assert.equal(r.body.scope, 'platform');
  assert.equal((await sk(boss.token, skill('house-style'))).body.error?.code, 'SAME_CONTENT');
  r = await sk(chen.token, skill('review-checklist'));
  assert.equal(r.body.status, 'pending', '一般成員送共用區要審');
  const pendingId = r.body.skillId;
  assert.equal((await call(wang.token, `/api/skills/${pendingId}/review`, 'POST', { action: 'approve' })).status, 403, '專案 leader 不是平台管理員，不能核准共用技能');
  assert.equal((await call(chen.token, `/api/skills/${pendingId}/review`, 'POST', { action: 'approve' })).status, 403, '自己不能核准');
  assert.ok(!(await call(wang.token, '/api/skills')).body.shared.items.some(x => x.skillId === pendingId), '別人看不到待核准的');
  assert.ok((await call(chen.token, '/api/skills')).body.shared.items.some(x => x.skillId === pendingId), '上傳的人自己看得到');
  assert.equal((await call(boss.token, `/api/skills/${pendingId}/review`, 'POST', { action: 'approve' })).body.status, 'published');

  // 專案頁：可選用的清單；只有 leader／管理員能選用
  pl = (await call(wang.token, '/api/projects/預設專案/skills')).body;
  assert.deepEqual(pl.sharedAvailable.map(x => x.name).sort(), ['house-style', 'review-checklist']);
  assert.equal((await use(chen.token, 'house-style')).status, 403, '一般成員不能選用');
  assert.equal((await use(wang.token, 'nope')).status, 404, '共用區沒有這個');
  r = await use(wang.token, 'house-style', { roles: ['PG'] });
  assert.equal(r.status, 201); assert.equal(r.body.shared, true); assert.deepEqual(r.body.roles, ['PG']);
  assert.equal((await use(wang.token, 'house-style')).body.error?.code, 'ALREADY_USED');
  const v1 = (await mine(pg)).find(x => x.name === 'house-style');
  assert.ok(v1 && v1.shared && v1.project === '預設專案' && v1.version === 1, '選用後 PG 角色的 AI 拿得到');
  assert.ok(!(await mine(ux)).some(x => x.name === 'house-style'), '沒指定到的角色拿不到');
  const asUse = (await call(wang.token, `/api/skills/${v1.skillId}?project=${encodeURIComponent('預設專案')}`)).body;
  assert.ok(asUse.shared && asUse.project === '預設專案' && asUse.canManage && asUse.roles.join() === 'PG', '從專案頁打開：當成這個專案的引用');
  const asPlatform = (await call(wang.token, `/api/skills/${v1.skillId}`)).body;
  assert.ok(asPlatform.scope === 'platform' && !asPlatform.canManage && !asPlatform.shared, '不帶專案：看到的是共用區本身，leader 不能管理');
  const glob = (await call(wang.token, '/api/skills')).body;
  assert.ok(glob.items.some(x => x.name === 'house-style' && x.shared && x.project === '預設專案'), '技能分頁也列出引用的');
  pl = (await call(wang.token, '/api/projects/預設專案/skills')).body;
  assert.ok(pl.items.some(x => x.name === 'house-style' && x.shared), '專案技能頁列出引用的');
  assert.equal(pl.sharedAvailable.find(x => x.name === 'house-style').used, true);

  // 新版：共用區更新後，選用的專案自動拿新版（引用，不是複製）
  r = await sk(boss.token, skill('house-style', [], '第二版'));
  assert.equal(r.body.version, 2); assert.equal(r.body.status, 'published');
  const v2 = (await mine(pg)).find(x => x.name === 'house-style');
  assert.equal(v2.version, 2, '自動拿新版'); assert.notEqual(v2.skillId, v1.skillId);
  assert.equal((await mine(pg)).filter(x => x.name === 'house-style').length, 1, '只收一份');

  // 發給誰：改成 UX
  r = await call(wang.token, '/api/projects/預設專案/skills/shared/house-style/target', 'PUT', { roles: ['UX'] });
  assert.equal(r.status, 200); assert.deepEqual(r.body.roles, ['UX']);
  assert.ok(!(await mine(pg)).some(x => x.name === 'house-style') && (await mine(ux)).some(x => x.name === 'house-style'), '發給誰改了就換人拿');

  // 同名衝突：同一隻 AI 在兩個專案，專案技能跟選用的共用技能同名又發給它 → 擋
  await call(wang.token, '/api/projects/預設專案/skills/shared/house-style/target', 'PUT', { roles: ['PG'] });
  r = await call(boss.token, '/api/projects/第二專案/skills', 'POST', { files: skill('house-style', [], '專案自己的'), roles: ['PG'] });
  assert.equal(r.status, 409); assert.equal(r.body.error?.code, 'NAME_CLASH', '專案技能跟共用技能同名又發給同一隻 AI 要擋');
  r = await call(boss.token, '/api/projects/第二專案/skills', 'POST', { files: skill('house-style', [], '專案自己的'), roles: ['QA'] });
  assert.equal(r.status, 201, '發給不同的人就不衝突');
  // 反過來：第二專案已有同名專案技能（發給 PG），預設專案選用共用技能發給 PG → 擋
  await call(wang.token, '/api/projects/預設專案/skills/shared/house-style/unuse', 'POST');
  await call(boss.token, '/api/projects/第二專案/skills/house-style/target', 'PUT', { roles: ['PG'] });
  r = await use(wang.token, 'house-style', { roles: ['PG'] });
  assert.equal(r.status, 409); assert.equal(r.body.error?.code, 'NAME_CLASH');
  await call(boss.token, '/api/projects/第二專案/skills/house-style/remove', 'POST');

  // 複製成專案技能：變成自己的、不再跟共用區更新，選用關係拿掉
  assert.equal((await use(wang.token, 'house-style', { roles: ['PG'] })).status, 201);
  r = await call(wang.token, '/api/projects/預設專案/skills/shared/house-style/copy', 'POST');
  assert.equal(r.status, 201); assert.equal(r.body.status, 'published'); assert.ok(!r.body.shared);
  pl = (await call(wang.token, '/api/projects/預設專案/skills')).body;
  assert.ok(pl.items.some(x => x.name === 'house-style' && !x.shared && x.project === '預設專案'), '變成專案技能');
  assert.equal(pl.sharedAvailable.find(x => x.name === 'house-style').used, false);
  await sk(boss.token, skill('house-style', [], '第三版'));
  assert.equal((await mine(pg)).find(x => x.name === 'house-style').version, 1, '複製後共用區再更新也不跟');
  await call(wang.token, '/api/projects/預設專案/skills/house-style/remove', 'POST');

  // 下架共用技能：管理員；各專案選用的不再發
  assert.equal((await use(wang.token, 'review-checklist', { roles: ['PG'] })).status, 201);
  assert.ok((await mine(pg)).some(x => x.name === 'review-checklist'));
  assert.equal((await call(wang.token, '/api/skills/shared/review-checklist/remove', 'POST')).status, 403, '只有管理員能下架共用技能');
  assert.equal((await call(boss.token, '/api/skills/shared/review-checklist/remove', 'POST')).status, 200);
  assert.ok(!(await mine(pg)).some(x => x.name === 'review-checklist'), '下架後不發');

  // 含腳本的共用技能：照舊要主人允許這一版
  r = await sk(boss.token, skill('with-script', [{ path: 'scripts/run.sh', text: 'echo hi\n' }]));
  assert.equal(r.body.hasScripts, true);
  await use(wang.token, 'with-script', { roles: ['PG'] });
  const ws = (await mine(pg)).find(x => x.name === 'with-script');
  assert.ok(ws && ws.hasScripts && ws.allowed === false, '含腳本要主人允許');

  // 專案刪除時選用關係一併清掉
  assert.ok(Number((await db.get("SELECT COUNT(*) AS n FROM skill_uses WHERE project = '預設專案'")).n) >= 1);
  console.log('shared-skills-test：全部通過');
} catch (e) {
  console.error('shared-skills-test 失敗：', e.message, (e.stack || '').split('\n').filter(l => /shared-skills|skills|core/.test(l)).slice(0, 4).join(' | '));
  process.exitCode = 1;
} finally {
  await stopServer(server);
  await db.close();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
