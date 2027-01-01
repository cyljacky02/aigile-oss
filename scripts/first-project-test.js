// 新站的第一批請求同時進來，只能建一個預設專案：一台、好幾台伺服器，讀取和加入混在一起；第一次沒建成，下一個請求要能再建。
// 用法：node scripts/first-project-test.js
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.ts';
import { dbStorage } from '../src/storage-db.ts';
import { appCaller } from './test-call.js';
import { openTestDb } from './test-db.js';

async function site(work) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-first-project-')), db = await openTestDb(path.join(dir, 'switch.db'), { legacyProjects: false });
  const server = (more = {}) => appCaller(createApp({ db: { ...db, ...more }, storage: dbStorage(db), docText: '', config: { openJoin: '1', rateLimitPerMin: '100000' } }));
  try { await work({ db, server, projects: () => db.all('SELECT id, name FROM projects') }); }
  finally {
    const { name } = await db.get('SELECT quote_ident(current_schema()) AS name');
    await db.run(`DROP SCHEMA ${name} CASCADE`); await db.close(); fs.rmSync(dir, { recursive: true, force: true });
  }
}
for (const count of [1, 3]) await site(async ({ db, server, projects }) => {
  const servers = Array.from({ length: count }, () => server());
  const replies = await Promise.all(servers.flatMap((call, i) => [0, 1, 2, 3].flatMap(n => [call(null, '/api/health'), call(null, '/api/join', 'POST', { name: `P${i}${n}` })])));
  assert.deepEqual(replies.filter(({ status }) => status >= 300), []);
  const rows = await projects();
  assert.deepEqual(rows.map(({ name }) => name), ['預設專案'], `${count} 台伺服器`);
  assert.equal(Number((await db.get('SELECT COUNT(*) AS n FROM project_events')).n), 1);
  // 每台記得的都是同一個（只有第一個加入的人是管理員，看得到它）
  const admins = await db.all('SELECT id FROM participants WHERE is_admin = 1'); assert.equal(admins.length, 1);
  const { token } = replies.find(({ body }) => body?.participant?.participantId === admins[0].id).body;
  for (const call of servers) assert.deepEqual((await call(token, '/api/projects')).body.items.map(({ id }) => id), [rows[0].id]);
});
await site(async ({ db, server, projects }) => {
  let broken = false;
  const { error } = console; console.error = () => {};
  const call = server({ batch: async (items, ...more) => { if (!broken && items.some(([sql]) => /insert into "projects"/.test(sql.text ?? sql))) { broken = true; throw new Error('disk full'); } return db.batch(items, ...more); } });
  assert.equal((await call(null, '/api/health')).status, 500); console.error = error;
  assert.ok(broken); assert.deepEqual(await projects(), []);
  assert.equal((await call(null, '/api/health')).status, 200); assert.equal((await projects()).length, 1);
});
await site(async ({ server, projects }) => {
  // 第一個請求就被拒絕：專案照樣建好，記憶體和資料庫才會一致
  const call = server(); assert.equal((await call('no-such-token', '/api/cards', 'POST', {})).status, 401);
  const [first] = await projects(); assert.equal(first?.name, '預設專案'); const { token } = (await call(null, '/api/join', 'POST', { name: 'Boss' })).body; assert.deepEqual((await call(token, '/api/projects')).body.items.map(({ id }) => id), [first.id]);
});
console.log('first-project-test：全部通過');
