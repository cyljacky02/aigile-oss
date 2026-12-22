// 契約測試：API 分派層對外的行為。換路由器前後都要一樣（在舊的自製路由器上先跑過）。
// 用法：node scripts/http-contract-test.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createApp } from '../src/core.js';
import { dbStorage } from '../src/storage-db.js';
import { openTestDb } from './test-db.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-http-contract-'));
const db = await openTestDb(path.join(temp, 'contract.db'));
const app = createApp({ db, storage: dbStorage(db), docText: '', flowsText: '# flows', config: { openJoin: '1', rateLimitPerMin: '100000', defaultAdmin: '1', adminPassword: 'first-pass-1' } });
const BASE = 'http://localhost';
const send = (token, p, method = 'GET', body, headers = {}) => app(new Request(BASE + p, { method,
  headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
  body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) }), BASE);
const expect = async (response, status, code) => {
  const r = await response, body = await r.json();
  assert.equal(r.status, status, `${r.status} ${JSON.stringify(body)}`);
  if (code) assert.equal(body.error.code, code);
  return body;
};
const NOT_FOUND = { error: { code: 'NOT_FOUND', message: '找不到此 API' } };

try {
  // 1. 成功與失敗的 JSON 回應帶同一組標頭
  for (const [p, status] of [['/api/roles', 200], ['/api/nope', 404], ['/api/me', 401]]) {
    const r = await send(null, p);
    assert.equal(r.status, status, p);
    assert.equal(r.headers.get('content-type'), 'application/json; charset=utf-8', p);
    assert.equal(r.headers.get('cache-control'), 'no-store', p);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff', p);
    assert.equal(r.headers.get('referrer-policy'), 'no-referrer', p);
    assert.match(r.headers.get('server-timing'), /(^|, )total;dur=[\d.]+$/, p);
  }

  // 2. 對不到的路徑與方法：一律 404，不先驗證身分
  for (const [method, p] of [['GET', '/api/nope'], ['GET', '/api/'], ['DELETE', '/api/roles'], ['OPTIONS', '/api/roles'], ['GET', '/api/roles/'], ['GET', '/api//roles'],
    ['GET', '/api/ROLES'], ['GET', '/api/r%6Fles'], ['GET', '/api/cards/a/b/c/d'], ['GET', '/api/projects//members']]) {
    assert.deepEqual(await expect(send(null, p, method), 404), NOT_FOUND, `${method} ${p}`);
  }
  assert.equal((await send(null, '/api/roles', 'HEAD')).status, 404, 'HEAD 不會自動變成 GET');

  // 3. 路徑參數：只解碼一次；壞的 % 編碼回 400，而且在驗證身分之前
  await expect(send(null, '/api/avatars/%E0%A4%A'), 400, 'INVALID_REQUEST');
  await expect(send(null, '/api/nope/%E0%A4%A'), 404, 'NOT_FOUND');
  await expect(send(null, '/api/avatars/a%2Fb'), 401, 'INVALID_TOKEN');

  // 4. 還在用預設帳密的管理員：改密碼失敗不能算數，之後仍然擋住其他 API
  const first = await expect(send(null, '/api/auth/password', 'POST', { username: 'admin', password: 'first-pass-1' }), 200);
  await expect(send(first.token, '/api/projects'), 403, 'MUST_CHANGE_CREDENTIALS');
  await expect(send(first.token, '/api/me/password', 'PUT', { username: 'boss', newPassword: 'x', newPasswordAgain: 'x', currentPassword: 'first-pass-1' }), 400);
  await expect(send(first.token, '/api/projects'), 403, 'MUST_CHANGE_CREDENTIALS');
  const changed = await expect(send(first.token, '/api/me/password', 'PUT', { username: 'boss', newPassword: 'second-pass-1', newPasswordAgain: 'second-pass-1', currentPassword: 'first-pass-1' }), 200);
  const admin = changed.token || first.token;
  const projects = (await expect(send(admin, '/api/projects'), 200)).items;
  assert.ok(projects.length >= 1);

  // 5. 固定路徑與參數路徑重疊：先註冊的優先
  assert.ok(Array.isArray((await expect(send(admin, '/api/files/audit'), 200)).items), '/api/files/audit 不是檔案代號');
  await expect(send(admin, '/api/files/:id'), 404, 'NOT_FOUND');
  assert.ok(Array.isArray((await expect(send(admin, '/api/participants/disabled'), 200)).items));
  // 身分檢查看的是真正會執行的那一支：reauth 要登入，同時對得上的 /api/auth/:method 不用
  await expect(send(null, '/api/auth/reauth', 'POST', { password: 'x' }), 401, 'INVALID_TOKEN');

  // 6. 中文專案代號編碼後找得到；多編一層就是另一個代號
  const id = encodeURIComponent(projects[0].id);
  await expect(send(admin, `/api/projects/${id}/members`), 200);
  assert.notEqual((await send(admin, `/api/projects/${encodeURIComponent(id + '%')}/members`)).status, 200);

  // 7. 請求內容：壞 JSON 400、超過上限 413、正常只處理一次
  await expect(send(admin, '/api/messages', 'POST', '{bad'), 400, 'INVALID_REQUEST');
  await expect(send(admin, '/api/messages', 'POST', JSON.stringify({ text: 'x'.repeat(300 * 1024) })), 413, 'PAYLOAD_TOO_LARGE');
  await expect(send(admin, '/api/messages', 'POST', { text: 'dispatch-once', requestId: 'dispatch-once', project: projects[0].id, recipientIds: [] }), 201);
  const once = await db.get("SELECT COUNT(*) AS n FROM messages WHERE text = 'dispatch-once'");
  assert.equal(Number(once.n), 1);

  // 8. 不是 JSON 的回應原樣送出
  const flows = await send(admin, '/api/flows');
  assert.deepEqual([flows.headers.get('content-type'), flows.headers.get('cache-control'), await flows.text()], ['text/markdown; charset=utf-8', 'private, no-cache', '# flows']);
  const stages = r => r.headers.get('server-timing').replace(/;dur=[\d.]+/g, '');
  assert.equal(stages(flows), 'proj, auth, route, total');
  assert.equal(stages(await send(admin, '/api/projects')), 'proj, auth, settings, people, views, route, json, total');

  // 9. 同時進來的請求各用各的身分
  const people = await Promise.all(['甲', '乙', '丙'].map(name => expect(send(null, '/api/join', 'POST', { name: '並行' + name }), 201)));
  const seen = await Promise.all(Array.from({ length: 30 }, (_, i) => expect(send(people[i % 3].token, '/api/me'), 200)));
  seen.forEach((me, i) => assert.equal(me.participantId, people[i % 3].participant.participantId));

  // 10. AI 讀到人寫的內容要標示；人類讀的不標。收件匣會在內部呼叫另外幾支 API
  const ai = await expect(send(admin, '/api/my-ais', 'POST', { projects: [projects[0].id], roleKey: 'PG', role: '程式開發', name: '契約助手', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' }), 201);
  assert.ok((await expect(send(ai.token, '/api/messages?limit=5'), 200)).untrusted_content.includes('text'));
  assert.equal((await expect(send(admin, '/api/messages?limit=5'), 200)).untrusted_content, undefined);
  for (const token of [admin, ai.token]) assert.ok(Array.isArray((await expect(send(token, '/api/response-items'), 200)).items));

  // 11. MCP 走自己的協定：GET 是 405，工具呼叫回到同一個分派層
  assert.equal((await send(null, '/api/mcp')).status, 405);
  await expect(send(admin, '/api/mcp', 'POST', {}), 403, 'FORBIDDEN');
  console.log('http-contract-test：全部通過（標頭、404／HEAD、參數解碼、失敗不生效、優先順序、請求內容、並行身分、AI 標示）');
} finally {
  await db.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
