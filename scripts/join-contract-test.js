// 申請加入專案的 8 支 API：回應內容、錯誤代碼和檢查順序。流程和權限的情境在 join-request-test。
// 用法：node scripts/join-contract-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('join-contract');
const { db, ok, fails, person, ai, pushed } = kit;
const A = '預設專案', B = '第二專案';
const project = async (id, name, visibility, extra = '') => db.run(`INSERT INTO projects (id, name, visibility, archived, created_at) VALUES (?, ?, ?, ${extra || 0}, ?)`, id, name, visibility, '2026-02-01T00:00:00.000Z');
try {
  const admin = await person('Admin', [A, B]);
  const lead = await person('Lead', [A]), amy = await person('Amy', []), bob = await person('Bob', [B]), cat = await person('Cat', []);
  await project('p-open', 'Open', 'open');
  await project('p-private', 'Private', 'private');
  await project('p-old', 'Old', 'review', 1);
  await db.run("INSERT INTO app_settings (key, value) VALUES ('project_leaders', ?)", JSON.stringify({ [A]: [lead.id], 'p-private': [bob.id] }));
  const bot = await ai(bob, 'Bot', [B]);
  const at = id => `/api/projects/${id}`;
  const notices = async someone => (await ok(someone, '/api/me/notices')).items.map(({ kind, detail }) => ({ kind, detail }));
  const events = async id => (await db.all('SELECT text FROM project_events WHERE project_id = ? ORDER BY id', id)).map(row => row.text);
  pushed();

  // PUT join-settings：先找專案，再看權限，最後才檢查內容
  await fails(404, 'NOT_FOUND', lead, at('nope') + '/join-settings', 'PUT', { open: true });
  await fails(403, 'FORBIDDEN', bot, at(A) + '/join-settings', 'PUT', { open: true });
  await fails(403, 'NOT_REVIEWER', amy, at(A) + '/join-settings', 'PUT', { note: 'x'.repeat(101) });
  await fails(404, 'NOT_FOUND', lead, at('p-private') + '/join-settings', 'PUT', { open: true });
  await fails(400, 'INVALID_REQUEST', lead, at(A) + '/join-settings', 'PUT', { open: true, note: 'x'.repeat(101) });
  await fails(400, 'INVALID_REQUEST', lead, at(A) + '/join-settings', 'PUT', { open: true, note: 'a\nb' });
  assert.deepEqual(await ok(lead, at(A) + '/join-settings', 'PUT', { open: true, note: '  hello  ' }), { project: A, open: true, note: 'hello', pending: 0 });
  assert.deepEqual(await events(A), [], '本來就開放：不記異動');
  assert.deepEqual(await ok(lead, at(A) + '/join-settings', 'PUT', { open: 'true' }), { project: A, open: false, note: '', pending: 0 }, '只有 true 才算開放');
  assert.deepEqual(await ok(admin, at(A) + '/join-settings', 'PUT', { open: true, note: 'come in' }), { project: A, open: true, note: 'come in', pending: 0 });
  assert.deepEqual(await events(A), ['Lead 關閉「開放申請加入」', 'Admin 打開「開放申請加入」']);
  assert.deepEqual(await ok(admin, at(B) + '/join-settings', 'PUT', {}), { project: B, open: false, note: '', pending: 0 });

  // 可以申請的專案：兩個網址一樣；不列已加入、封存、私人、沒開放的
  await fails(403, 'FORBIDDEN', bot, '/api/join/projects');
  const listed = await ok(amy, '/api/join/projects');
  assert.deepEqual(listed, { items: [
    { id: A, name: A, visibility: 'review', note: 'come in', open: true, leaders: ['Lead'], admin: null, members: 2, status: null, lastRejected: null },
    { id: 'p-open', name: 'Open', visibility: 'open', note: '', open: true, leaders: [], admin: 'Admin', members: 0, status: null, lastRejected: null },
  ] });
  assert.deepEqual(await ok(amy, '/api/joinable-projects'), listed);

  // 直接加入
  await fails(403, 'FORBIDDEN', bot, at('p-open') + '/join', 'POST');
  await fails(404, 'NOT_FOUND', amy, at('nope') + '/join', 'POST');
  await fails(404, 'NOT_FOUND', amy, at('p-private') + '/join', 'POST');
  await fails(403, 'JOIN_CLOSED', amy, at(A) + '/join', 'POST');
  for (let i = 0; i < 2; i++) assert.deepEqual(await ok(cat, at('p-open') + '/join', 'POST'), { project: 'p-open', status: 'approved', joined: true }, '再按一次也一樣');
  assert.equal((await db.get('SELECT projects FROM participants WHERE id = ?', cat.id)).projects, 'p-open');

  // 送出申請
  const apply = (someone, id, body) => [someone, at(id) + '/join-requests', 'POST', body];
  await fails(403, 'FORBIDDEN', ...apply(bot, A, {}));
  await fails(403, 'JOIN_CLOSED', ...apply(amy, 'nope', {}));
  await fails(404, 'NOT_FOUND', ...apply(amy, 'p-private', {}));
  await fails(409, 'JOIN_DIRECT', ...apply(cat, 'p-open', {}));
  await fails(403, 'JOIN_CLOSED', ...apply(amy, B, {}));
  await fails(409, 'ALREADY_MEMBER', ...apply(bob, B, {}));
  await fails(409, 'PROJECT_ARCHIVED', ...apply(amy, 'p-old', {}));
  await fails(400, 'INVALID_REQUEST', ...apply(amy, A, { note: 'x'.repeat(201) }));
  const first = await ok(...apply(amy, A, { note: '  help  ' }));
  assert.deepEqual(first, { id: first.id, project: A, status: 'pending' });
  assert.match(first.id, /^jr_/);
  await fails(409, 'JOIN_PENDING', ...apply(amy, A, {}));
  assert.deepEqual(await notices(lead), [{ kind: 'join_request', detail: `Amy 申請加入「${A}」` }]);
  assert.deepEqual(await notices(admin), [], '有專案負責人就不通知管理員');
  await ok(admin, at(B) + '/join-settings', 'PUT', { open: true });
  const second = await ok(...apply(cat, B, {}));
  assert.deepEqual(await notices(admin), [{ kind: 'join_request', detail: `Cat 申請加入「${B}」` }], '沒有負責人就通知管理員');
  assert.equal((await ok(amy, '/api/join/projects')).items[0].status, 'pending');

  // 待審清單
  await fails(403, 'FORBIDDEN', bot, '/api/join-requests');
  const row = (id, projectId, who, note) => ({ id, project: projectId, projectName: projectId, participantId: who.id, name: who.name, role: '', note, lastRejected: null });
  const pending = async (someone, query = '') => (await ok(someone, '/api/join-requests' + query)).items.map(({ createdAt, ...item }) => { assert.match(createdAt, /^20\d\d-.*Z$/); return item; });
  assert.deepEqual(await pending(admin), [row(first.id, A, amy, 'help'), row(second.id, B, cat, '')]);
  assert.deepEqual(await pending(lead), [row(first.id, A, amy, 'help')]);
  assert.deepEqual(await pending(admin, `?project=${B}`), [row(second.id, B, cat, '')]);
  assert.deepEqual(await pending(lead, `?project=${B}`), []);
  assert.deepEqual(await pending(bob), []);
  // 收件匣用同一份清單
  const inbox = async someone => (await ok(someone, '/api/response-items')).items.filter(item => JSON.stringify(item).includes(first.id));
  assert.equal((await inbox(lead)).length, 1);
  assert.equal((await inbox(admin)).length, 0, '負責人還有一天可以處理');

  // 拒絕
  const decide = (someone, id, how, body) => [someone, `/api/join-requests/${id}/${how}`, 'POST', body];
  await fails(404, 'NOT_FOUND', ...decide(lead, 'nope', 'reject', { reason: 'no' }));
  await fails(403, 'NOT_REVIEWER', ...decide(bob, first.id, 'reject', {}));
  await fails(403, 'FORBIDDEN', ...decide(bot, first.id, 'reject', {}));
  await fails(400, 'INVALID_REQUEST', ...decide(lead, first.id, 'reject', { reason: '  ' }));
  await fails(400, 'INVALID_REQUEST', ...decide(lead, first.id, 'reject', { reason: 'x'.repeat(201) }));
  pushed();
  assert.deepEqual(await ok(...decide(lead, first.id, 'reject', { reason: ' full ' })), { id: first.id, status: 'rejected' });
  assert.deepEqual(pushed('join'), [{ ids: [amy.id], type: 'join', data: { project: A, name: A, status: 'rejected' } }]);
  assert.deepEqual(await notices(amy), [{ kind: 'join_rejected', detail: `「${A}」沒有核准你的申請：full` }]);
  await fails(409, 'JOIN_DECIDED', ...decide(lead, first.id, 'approve', {}));
  const again = await ok(...apply(amy, A, {}));
  assert.equal((await ok(lead, '/api/join-requests')).items[0].lastRejected.reason, 'full');
  assert.equal((await ok(amy, '/api/join/projects')).items[0].lastRejected, null, '正在審核時不顯示上次的原因');

  // 核准
  await fails(403, 'NOT_REVIEWER', ...decide(amy, again.id, 'approve', {}));
  await fails(400, 'INVALID_REQUEST', ...decide(lead, again.id, 'approve', { role: 'x'.repeat(11) }));
  await db.run("UPDATE participants SET status = 'disabled' WHERE id = ?", cat.id);
  await db.run("UPDATE app_settings SET value = 'changed' WHERE key = 'people_ver'");
  await ok(admin, '/api/me', 'PATCH', { avatar: 'A' }); // 讓成員快取重讀
  await fails(409, 'APPLICANT_GONE', ...decide(admin, second.id, 'approve', {}));
  await db.run('UPDATE projects SET visibility = ? WHERE id = ?', 'private', B);
  await fails(409, 'JOIN_CLOSED', ...decide(admin, second.id, 'approve', {}));
  await db.run('UPDATE projects SET visibility = ?, archived = 1 WHERE id = ?', 'review', B);
  await fails(409, 'PROJECT_ARCHIVED', ...decide(admin, second.id, 'approve', {}));
  // 專案裡已經有同名的人：不能加入，申請還在，改好名字再核准一次就好
  const rename = async (person, name) => {
    await db.run('UPDATE participants SET name = ? WHERE id = ?', name, person.id);
    await db.run("UPDATE app_settings SET value = ? WHERE key = 'people_ver'", name);
    await ok(admin, '/api/me', 'PATCH', { avatar: 'A' });
  };
  await rename(lead, 'Amy');
  await fails(409, 'NAME_TAKEN', ...decide(lead, again.id, 'approve', { readOnly: true }));
  assert.equal((await db.get('SELECT status FROM join_requests WHERE id = ?', again.id)).status, 'pending', '沒加入就不算核准');
  await rename(lead, 'Lead');
  pushed();
  assert.deepEqual(await ok(...decide(lead, again.id, 'approve', { role: ' QA ', readOnly: true })),
    { id: again.id, status: 'approved', project: A, participantId: amy.id, role: 'QA', readOnly: true });
  assert.deepEqual(pushed('join'), [{ ids: [amy.id], type: 'join', data: { project: A, name: A, status: 'approved' } }]);
  await fails(409, 'JOIN_DECIDED', ...decide(lead, again.id, 'approve', {}));
  const saved = await db.get('SELECT status, role, read_only, decided_by, reason FROM join_requests WHERE id = ?', again.id);
  assert.deepEqual({ ...saved }, { status: 'approved', role: 'QA', read_only: 1, decided_by: lead.id, reason: '' });
  const setting = async key => JSON.parse((await db.get('SELECT value FROM app_settings WHERE key = ?', key)).value);
  assert.deepEqual((await setting('read_only'))[A], [amy.id]);
  assert.equal((await setting('project_roles'))[amy.id][A], 'QA');
  assert.equal((await events(A)).at(-1), 'Lead 核准 Amy 加入（QA），唯讀');
  assert.ok((await notices(amy)).some(({ kind, detail }) => kind === 'join_approved' && detail === `「${A}」已核准你加入（唯讀）`));
  console.log('join-contract-test：全部通過');
} catch (error) {
  console.error('join-contract-test 失敗：', error.stack);
  process.exitCode = 1;
} finally {
  await kit.close();
}
