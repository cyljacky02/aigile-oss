// 訊息刪除、復原、清空和到期清除（recovery 的 8 支 API 和排程）：回應內容、錯誤代碼、檢查順序、同時修改。
// 專案復原和次工作區的情境在 project-governance-test。用法：node scripts/message-recovery-contract-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('recovery-contract');
const { db, ok, fails, person, signIn, ai, pushed } = kit;
const A = '預設專案', B = '第二專案', DAY = 86_400_000, POLICY = '/api/workspace/delete-policy';
try {
  const admin = await signIn(await person('Admin', [A, B]));
  const amy = await person('Amy', [A]), bob = await person('Bob', [A]), viewer = await person('Viewer', [A]), out = await person('Out', [B]);
  await ok(admin, '/api/members/matrix', 'PUT', { changes: [{ id: viewer.id, readOnlyIn: [A] }] });
  const bot = await ai(amy, 'Bot', [A]);
  let number = 0;
  const post = async (someone, text, extra = {}) => { const sent = await ok(someone, '/api/messages', 'POST', { requestId: `m${++number}`, project: A, text, recipientIds: [], ...extra }); return sent.messageId; };
  const message = async id => ({ ...await db.get('SELECT text, deleted_at, deleted_by, purge_at, clear_id, purged_at FROM messages WHERE id = ?', id) });
  const audit = async action => (await db.all('SELECT actor_id, project, target_id, detail, workspace_id FROM audit_log WHERE action = ? ORDER BY seq', action)).map(row => ({ ...row, detail: JSON.parse(row.detail) }));
  const revision = async () => (await db.get("SELECT revision FROM workspaces WHERE id = 'default'")).revision;
  const remove = (someone, id) => [someone, `/api/messages/${id}`, 'DELETE'];
  const restore = (someone, id) => [someone, `/api/messages/${id}/restore`, 'POST', {}];
  const policy = body => [admin, POLICY, 'PUT', body];

  // 復原政策
  await fails(403, 'NOT_ADMIN', amy, POLICY);
  await fails(403, 'NOT_ADMIN', bot, POLICY);
  await fails(403, 'NOT_ADMIN', amy, POLICY, 'PUT', {});
  assert.deepEqual(await ok(admin, POLICY), { recoveryDays: 30, defaultRecoveryDays: 30, workspaceRecoveryDays: null, deleteOwnMessages: 'members' });
  await fails(400, 'INVALID_REQUEST', ...policy({}));
  for (const recoveryDays of [-1, 366, 1.5, '7']) await fails(400, 'INVALID_REQUEST', ...policy({ recoveryDays }));
  await fails(400, 'INVALID_REQUEST', ...policy({ deleteOwnMessages: 'all' }));
  assert.deepEqual(await ok(...policy({ recoveryDays: 7 })), { recoveryDays: 7, defaultRecoveryDays: 30, workspaceRecoveryDays: 7, deleteOwnMessages: 'members' });
  assert.deepEqual(await ok(...policy({ deleteOwnMessages: 'admins' })), { recoveryDays: 7, defaultRecoveryDays: 30, workspaceRecoveryDays: 7, deleteOwnMessages: 'admins' }, '沒帶的不變');
  assert.deepEqual((await audit('workspace.recovery_policy')).map(({ actor_id, project, target_id, detail }) => ({ actor_id, project, target_id, detail })), [
    { actor_id: admin.id, project: null, target_id: 'default', detail: { recoveryDays: 7 } },
    { actor_id: admin.id, project: null, target_id: 'default', detail: { deleteOwnMessages: 'admins' } },
  ]);
  await db.run("INSERT INTO app_settings (key, value) VALUES ('recovery_days', '5')");
  assert.equal((await ok(...policy({ recoveryDays: null }))).recoveryDays, 5, 'null＝用平台預設');
  await db.run("DELETE FROM app_settings WHERE key = 'recovery_days'");
  await ok(...policy({ recoveryDays: 7 }));

  // 刪除：誰能刪
  const mine = await post(amy, 'mine'), kept = await post(bob, 'kept');
  await fails(403, 'FORBIDDEN', ...remove(bot, mine));
  await fails(404, 'NOT_FOUND', ...remove(amy, 'nope'));
  await fails(404, 'NOT_FOUND', ...remove(out, mine));
  await fails(403, 'READ_ONLY', ...remove(viewer, mine));
  await fails(403, 'NOT_ADMIN', ...remove(amy, mine));
  await ok(...policy({ deleteOwnMessages: 'members' }));
  await fails(403, 'NOT_ADMIN', ...remove(bob, mine));
  const can = async (someone, id) => { const { canDelete, canRestore } = await ok(someone, `/api/messages/${id}`); return [canDelete, canRestore]; };
  assert.deepEqual([await can(amy, mine), await can(bob, mine), await can(admin, mine), await can(bot, mine), await can(viewer, mine)],
    [[true, false], [false, false], [true, false], [false, false], [false, false]]);
  // 有人被 @：刪掉之後通知一起結束
  const asked = await post(amy, 'question', { recipientIds: [bob.id] });
  const before = await revision();
  pushed();
  const gone = await ok(...remove(amy, asked));
  assert.deepEqual([gone.ok, gone.message.messageId, gone.message.text, gone.message.canDelete, gone.message.canRestore], [true, asked, '', false, true]);
  assert.deepEqual(pushed('message_deleted').map(({ data, workspace }) => ({ data, workspace })), [{ data: { project: A, id: asked }, workspace: 'default' }]);
  const stored = await message(asked);
  assert.equal(stored.text, 'question');
  assert.equal(stored.deleted_by, amy.id);
  assert.equal(Date.parse(stored.purge_at) - Date.parse(stored.deleted_at), 7 * DAY);
  assert.equal((await db.get('SELECT status FROM notifications WHERE message_id = ?', asked)).status, 'acked');
  assert.equal(await revision(), before + 1);
  assert.deepEqual(await audit('message.delete'), [{ actor_id: amy.id, project: A, target_id: asked, detail: { days: 7 }, workspace_id: 'default' }]);
  await fails(410, 'MESSAGE_DELETED', ...remove(amy, asked));
  // 有流程或決策證據的不能刪：自己是證據，或回覆的那一則是
  const proof = await post(bob, 'proof'), reply = await post(amy, 'reply', { replyToMessageId: proof });
  await db.run('INSERT INTO decision_resolutions (message_id, resolved_by, resolved_at) VALUES (?,?,?)', kept, admin.id, '2026-01-01T00:00:00.000Z');
  await db.run("INSERT INTO approvals (message_id, reply_id, participant_id, at, action, project) VALUES (?,'r',?,?,'commit',?)", proof, admin.id, '2026-01-01T00:00:00.000Z', A);
  for (const id of [kept, proof, reply]) await fails(409, 'PROTECTED_EVIDENCE', ...remove(admin, id));
  assert.deepEqual(await can(admin, kept), [false, false]);

  // 復原
  await fails(403, 'FORBIDDEN', ...restore(bot, asked));
  await fails(403, 'NOT_ADMIN', ...restore(bob, asked));
  await fails(409, 'RECOVERY_CHANGED', ...restore(admin, mine));
  const back = await ok(...restore(amy, asked));
  assert.deepEqual([back.ok, back.message.text, back.message.canDelete, back.message.canRestore], [true, 'question', true, false]);
  assert.deepEqual(await message(asked), { text: 'question', deleted_at: null, deleted_by: null, purge_at: null, clear_id: null, purged_at: null });
  assert.equal(pushed('message_restored').length, 1);
  await ok(...remove(admin, mine));
  await fails(403, 'NOT_ADMIN', ...restore(amy, mine)); // 管理員刪的，作者不能自己復原
  await db.run('UPDATE messages SET purge_at = ? WHERE id = ?', '2026-01-01T00:00:00.000Z', mine);
  await fails(409, 'RECOVERY_EXPIRED', ...restore(admin, mine));

  // 清空專案
  const CLEAR = `/api/projects/${A}/messages/clear`;
  await fails(403, 'NOT_ADMIN', amy, CLEAR + '-preview');
  await fails(404, 'NOT_FOUND', admin, '/api/projects/nope/messages/clear-preview');
  const shot = await post(bob, 'with file');
  await db.run('UPDATE messages SET file_id = ? WHERE id = ?', 'file-1', shot);
  const preview = await ok(admin, CLEAR + '-preview');
  const total = Number((await db.get('SELECT COUNT(*) AS n FROM messages WHERE project = ? AND deleted_at IS NULL', A)).n) - 3; // 3 則是證據
  assert.deepEqual({ ...preview, purgeAt: null }, { projectId: A, name: A, counts: { messages: total, files: 1 }, recoveryDays: 7, purgeAt: null, canClear: true });
  // 要先在這台裝置重新驗證，才檢查內容
  await db.run('UPDATE devices SET reauth_at = NULL WHERE participant_id = ?', admin.id);
  await fails(403, 'REAUTH_REQUIRED', admin, CLEAR, 'POST', { confirmName: 'x' });
  await fails(403, 'REAUTH_REQUIRED', ...policy({}));
  await db.run('UPDATE devices SET reauth_at = ? WHERE participant_id = ?', Date.now(), admin.id);
  await fails(400, 'INVALID_REQUEST', admin, CLEAR, 'POST', { confirmName: 'x' });
  await fails(400, 'INVALID_REQUEST', admin, CLEAR, 'POST', {});
  pushed();
  const cleared = await ok(admin, CLEAR, 'POST', { confirmName: ` ${A} ` });
  assert.deepEqual({ ...cleared, clearId: null, purgeAt: null }, { ok: true, clearId: null, projectId: A, name: A, counts: preview.counts, recoveryDays: 7, purgeAt: null, canClear: true, messages: total });
  assert.deepEqual(pushed('messages_cleared').map(item => item.data), [{ project: A, id: cleared.clearId }]);
  assert.equal((await message(shot)).clear_id, cleared.clearId);
  assert.equal((await message(kept)).deleted_at, null, '證據留著');
  await fails(403, 'NOT_ADMIN', amy, '/api/message-clears');
  await fails(404, 'NOT_FOUND', admin, '/api/message-clears?project=nope');
  const listed = await ok(admin, '/api/message-clears');
  assert.deepEqual(listed.items.map(({ clearedAt, purgeAt, ...item }) => { assert.ok(clearedAt < purgeAt); return item; }), [{ clearId: cleared.clearId, projectId: A, name: A, canRestore: true, messages: total }]);
  assert.deepEqual(await ok(admin, `/api/message-clears?project=${A}`), listed);
  assert.deepEqual(await ok(admin, `/api/message-clears?project=${B}`), { items: [] });
  const undo = (someone, id) => [someone, `/api/message-clears/${id}/restore`, 'POST', {}];
  await fails(403, 'NOT_ADMIN', ...undo(amy, cleared.clearId));
  await fails(404, 'NOT_FOUND', ...undo(admin, 'nope'));
  assert.deepEqual(await ok(...undo(admin, cleared.clearId)), { ok: true, clearId: cleared.clearId, projectId: A, restored: total });
  assert.deepEqual(pushed('messages_restored').map(item => item.data), [{ project: A, id: cleared.clearId }]);
  await fails(404, 'NOT_FOUND', ...undo(admin, cleared.clearId));
  const second = await ok(admin, CLEAR, 'POST', { confirmName: A });
  await db.run('UPDATE messages SET purge_at = ? WHERE clear_id = ?', '2026-01-01T00:00:00.000Z', second.clearId);
  await fails(409, 'RECOVERY_EXPIRED', ...undo(admin, second.clearId));
  assert.deepEqual((await ok(admin, '/api/message-clears')).items, []);

  // 排程清掉到期的，留下紀錄；再跑一次沒有東西
  const { messagesPurged } = await kit.runScheduled();
  assert.equal(messagesPurged, total + 1, '清空的加上前面到期的那一則');
  assert.deepEqual([(await message(shot)).text, (await message(shot)).purged_at !== null], ['', true]);
  assert.equal((await audit('message.purge')).length, total + 1);
  assert.deepEqual((await audit('message.purge'))[0].actor_id, null);
  assert.equal((await kit.runScheduled()).messagesPurged, 0);

  // 復原期 0 天：馬上清掉
  await ok(...policy({ recoveryDays: 0 }));
  const now = await post(amy, 'now');
  const erased = await ok(...remove(amy, now));
  assert.deepEqual([erased.message.text, erased.message.canRestore, (await message(now)).text], ['', false, '']);
  assert.notEqual((await message(now)).purged_at, null);
  await post(amy, 'again');
  const wiped = await ok(admin, CLEAR, 'POST', { confirmName: A });
  assert.deepEqual([wiped.messages, wiped.recoveryDays], [1, 0]);
  assert.equal((await db.get('SELECT text FROM messages WHERE clear_id = ?', wiped.clearId)).text, '');
  await ok(...policy({ recoveryDays: 7 }));

  // 檢查完到寫入之間有變：整批取消
  const late = await post(amy, 'late'), batch = db.batch;
  const interrupt = work => { db.batch = async (...args) => { db.batch = batch; await work(); return batch(...args); }; };
  interrupt(() => db.run('UPDATE messages SET deleted_at = ? WHERE id = ?', '2026-01-01T00:00:00.000Z', late));
  await fails(409, 'RECOVERY_CHANGED', ...remove(amy, late));
  assert.equal((await message(late)).deleted_by, null);
  await db.run('UPDATE messages SET deleted_at = NULL WHERE id = ?', late);
  await db.run('UPDATE participants SET is_admin = 1 WHERE id = ?', bob.id);
  interrupt(() => db.run("UPDATE participants SET is_admin = 0, platform_role = 'none' WHERE id = ?", admin.id));
  await fails(403, 'NOT_ADMIN', ...policy({ recoveryDays: 9 }));
  assert.equal((await db.get("SELECT recovery_days_override AS days FROM workspaces WHERE id = 'default'")).days, 7);
  console.log('message-recovery-contract-test：全部通過');
} catch (error) {
  console.error('message-recovery-contract-test 失敗：', error.stack);
  process.exitCode = 1;
} finally {
  await kit.close();
}
