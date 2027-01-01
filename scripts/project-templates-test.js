// 契約測試：工作區的專案範本（GET／POST／PUT／DELETE /api/workspace/project-templates）
// 權限、欄位檢查的訊息與先後、別人先改過就 409、刪掉的看不到、各工作區分開
// 用法：node scripts/project-templates-test.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createApp } from '../src/core.ts';
import { dbStorage } from '../src/storage-db.ts';
import { openTestDb } from './test-db.js';
import { appCaller } from './test-call.js';
import { adminSession } from './test-admin.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-project-templates-'));
const db = await openTestDb(path.join(temp, 'templates.db'));
const app = createApp({ db, storage: dbStorage(db), docText: '', config: { openJoin: '1', rateLimitPerMin: '100000' } });
const call = appCaller(app);
const PATH = '/api/workspace/project-templates';
const ok = (r, status = 200) => { assert.equal(r.status, status, r.text); return r.body; };
const fails = (r, status, code, message) => { assert.deepEqual([r.status, r.body.error.code], [status, code], r.text); if (message) assert.equal(r.body.error.message, message); };

try {
  const owner = ok(await call(null, '/api/join', 'POST', { name: '範本管理員' }), 201);
  const member = ok(await call(null, '/api/join', 'POST', { name: '範本成員' }), 201);
  const admin = (await adminSession(call, owner.token)).token;
  const ai = ok(await call(admin, '/api/my-ais', 'POST', { projects: ['預設專案'], roleKey: 'PG', role: '程式開發', name: '範本助手', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' }), 201);
  const statuses = [['待處理', 'gray'], ['進行中', 'blue'], ['已完成', 'green']].map(([category, color]) => ({ name: category, category, color }));
  const spec = { name: '標準', visibility: 'review', statuses };

  // 誰能做什麼
  assert.deepEqual(ok(await call(admin, PATH)), { items: [], canManage: true });
  assert.deepEqual(ok(await call(member.token, PATH)), { items: [], canManage: false });
  fails(await call(ai.token, PATH), 403, 'FORBIDDEN');
  fails(await call(member.token, PATH, 'POST', spec), 403, 'NOT_ADMIN');
  fails(await call(member.token, PATH, 'POST', { name: '' }), 403, 'NOT_ADMIN');
  fails(await call(null, PATH), 401, 'INVALID_TOKEN');

  // 欄位檢查：名稱 → 可見度 → 看板欄位，只回第一個錯
  const NAME = '範本名稱須為 1～30 字，不可換行', VISIBILITY = '可見度須為 open、review 或 private', COLUMNS = '看板需有 3～12 個欄位';
  for (const [body, message] of [[{}, NAME], [[], '請求內容要是 JSON 物件'], ['text', '請求內容要是 JSON 物件'], [{ ...spec, name: 5 }, NAME], [{ ...spec, name: '  ' }, NAME], [{ ...spec, name: 'a\nb' }, NAME], [{ ...spec, name: '字'.repeat(31) }, NAME],
    [{ name: 'x', visibility: 'PRIVATE' }, VISIBILITY], [{ name: 'x' }, VISIBILITY], [{ ...spec, statuses: 'x' }, COLUMNS], [{ ...spec, statuses: undefined }, COLUMNS]]) {
    fails(await call(admin, PATH, 'POST', body), 400, 'INVALID_REQUEST', message);
  }
  fails(await call(admin, PATH, 'POST', '{bad', true), 400, 'INVALID_REQUEST', 'JSON 格式錯誤');

  // 建立、讀取：名稱去頭尾空白，30 個字以字數算（表情符號算一個）
  const long = '😀'.repeat(30);
  const created = ok(await call(admin, PATH, 'POST', { ...spec, name: `  ${long} `, extra: 1 }), 201);
  assert.match(created.id, /^pt_/);
  assert.deepEqual(created, { id: created.id, name: long, visibility: 'review', statuses });
  const second = ok(await call(admin, PATH, 'POST', { ...spec, name: 'A' }), 201);
  assert.deepEqual(ok(await call(member.token, PATH)).items, [second, created], '照名稱排');
  assert.deepEqual(ok(await call(member.token, `${PATH}/${created.id}`)), created);
  fails(await call(member.token, `${PATH}/pt_none`), 404, 'NOT_FOUND', '找不到可用的專案範本');

  // 修改：先看範本在不在，再檢查新內容，再比對原本的內容
  const original = { name: long, visibility: 'review', statuses }, next = { ...spec, name: '新名稱', visibility: 'private' };
  fails(await call(admin, `${PATH}/pt_none`, 'PUT', {}), 404, 'NOT_FOUND');
  fails(await call(admin, `${PATH}/${created.id}`, 'PUT', { name: '' }), 400, 'INVALID_REQUEST', NAME);
  fails(await call(admin, `${PATH}/${created.id}`, 'PUT', next), 400, 'INVALID_REQUEST', NAME); // 沒帶 expected
  fails(await call(admin, `${PATH}/${created.id}`, 'PUT', { ...next, expected: spec }), 409, 'TEMPLATE_CHANGED', '範本已變更，請重新讀取');
  assert.deepEqual(ok(await call(admin, `${PATH}/${created.id}`, 'PUT', { ...next, expected: original })), { id: created.id, ...next });
  fails(await call(admin, `${PATH}/${created.id}`, 'PUT', { ...next, expected: original }), 409, 'TEMPLATE_CHANGED');
  const race = await Promise.all(['甲', '乙'].map(name => call(admin, `${PATH}/${created.id}`, 'PUT', { ...next, name, expected: next })));
  assert.deepEqual(race.map(r => r.status).sort(), [200, 409], '同時改只有一個成功');

  // 刪除：看不到、不能再改
  fails(await call(member.token, `${PATH}/${second.id}`, 'DELETE', { expected: spec }), 403, 'NOT_ADMIN');
  fails(await call(admin, `${PATH}/${second.id}`, 'DELETE', { expected: spec }), 409, 'TEMPLATE_CHANGED');
  assert.deepEqual(ok(await call(admin, `${PATH}/${second.id}`, 'DELETE', { expected: { ...spec, name: 'A' } })), { ok: true });
  fails(await call(admin, `${PATH}/${second.id}`), 404, 'NOT_FOUND');
  assert.equal(ok(await call(admin, PATH)).items.length, 1);

  // 別的工作區的範本看不到
  await db.run("INSERT INTO workspaces (id, name) VALUES ('ws_other', 'Other')");
  await db.run("INSERT INTO project_templates (id, workspace_id, name, visibility, statuses_json) VALUES ('pt_other', 'ws_other', '別區', 'open', '[]')");
  fails(await call(admin, `${PATH}/pt_other`), 404, 'NOT_FOUND');
  assert.equal(ok(await call(admin, PATH)).items.length, 1);
  console.log('project-templates-test：全部通過（權限、欄位檢查、衝突、刪除、工作區分開）');
} finally {
  await db.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
