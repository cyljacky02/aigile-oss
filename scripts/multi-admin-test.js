// 多位管理員（PLAT-736）：設為／取消管理員、通知當事人、新管理員的權限、最後一位不能取消、AI 不能設
// 用法：node scripts/multi-admin-test.js
import './test-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.js';
import { dbStorage } from '../src/storage-db.ts';
import { openTestDb } from './test-db.js';
import { appCaller } from './test-call.js';
import { adminSession } from './test-admin.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-multi-admin-'));
const db = await openTestDb(path.join(temp, 'multi.db'));
const app = createApp({ db, storage: dbStorage(db), docText: '', config: { openJoin: '1', rateLimitPerMin: '100000', teamCacheMs: '0' } });
const call = appCaller(app);
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };

try {
  const owner = ok(await call(null, '/api/join', 'POST', { name: '第一位管理員' }), 201);
  const second = ok(await call(null, '/api/join', 'POST', { name: '第二位' }), 201);
  const plain = ok(await call(null, '/api/join', 'POST', { name: '一般成員' }), 201);
  const A = owner.participant.participantId, B = second.participant.participantId, C = plain.participant.participantId;
  const admin = await adminSession(call, owner.token);
  const admin2 = await adminSession(call, second.token, { username: 'second.admin' });
  const role = (id, r) => `/api/participants/${id}/workspace-role`;
  const put = (tok, id, r) => call(tok, role(id), 'PUT', { role: r });
  const flag = async id => Number((await db.get('SELECT is_admin FROM participants WHERE id = ?', id)).is_admin);
  const kinds = async tok => ok(await call(tok, '/api/me/notices')).items.map(n => n.kind).filter(k => k.startsWith('admin_'));

  // 一般成員不能設
  assert.equal((await put(plain.token, B, 'admin')).status, 403);
  // 設為管理員：寫紀錄、通知當事人
  ok(await put(admin.token, B, 'admin'));
  assert.equal(await flag(A), 1); assert.equal(await flag(B), 1, '兩位同時是管理員');
  assert.deepEqual(await kinds(second.token), ['admin_granted']);
  const n = ok(await call(second.token, '/api/me/notices')).items.find(x => x.kind === 'admin_granted');
  assert.equal(n.detail, '第一位管理員', '通知寫是誰設的');
  // 重複設定不再寫通知
  ok(await put(admin.token, B, 'admin'));
  assert.equal((await kinds(second.token)).length, 1);
  // 新管理員真的有管理員權限
  // 新管理員真的能做管理員的事：自己再設第三位，再取消
  ok(await put(admin2.token, C, 'admin'));
  assert.equal(await flag(C), 1);
  ok(await put(admin2.token, C, 'member'));
  assert.equal(await flag(C), 0);
  // 加入申請同時通知所有管理員（沒有專案負責人時）
  // AI 不能被設為管理員
  const ai = ok(await call(owner.token, '/api/my-ais', 'POST', { projects: ['預設專案'], roleKey: 'PG', role: 'PG', name: '程式助手', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' }), 201);
  assert.ok([404, 400, 403].includes((await put(admin.token, ai.participantId, 'admin')).status), 'AI 不能設為管理員');
  assert.equal(await flag(ai.participantId), 0);
  // 取消管理員：通知當事人，仍剩一位
  ok(await put(admin.token, B, 'member'));
  assert.equal(await flag(B), 0);
  assert.deepEqual(await kinds(second.token), ['admin_revoked', 'admin_granted']);
  assert.equal((await put(admin2.token, C, 'admin')).status, 403, '取消後不再有管理員權限');
  // 最後一位不能取消
  const last = await put(admin.token, A, 'member');
  assert.equal(last.status, 409, JSON.stringify(last.body));
  assert.equal(await flag(A), 1);
  // 稽核紀錄兩筆
  const audit = ok(await call(admin.token, `/api/audit-log?action=workspace.admin_role&actorId=${A}&limit=10`)).items;
  assert.equal(audit.length, 2, '第一位做的兩筆');
  console.log('multi-admin-test: 設為／取消管理員、通知、新管理員權限、最後一位、AI 不能設 通過');
} finally {
  await db.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
