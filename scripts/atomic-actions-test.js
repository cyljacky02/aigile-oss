// 一個動作要寫好幾次資料庫。伺服器停在任何一次寫入，資料庫都要跟動作之前一模一樣（#59），重做一次就成功。
// 另外：有人一直發訊息時，照游標往後讀的人不會漏掉任何一則。
// 用法：node scripts/atomic-actions-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('atomic-actions');
const { app, db, call, ok, person } = kit, { run, batch, get, all, query } = db;
const error = console.error;
let left = Infinity, count = 0;
/** 第 left 次寫入開始，資料庫什麼都不回應 */
const alive = write => { if (left < 1) throw new Error('伺服器停了'); if (write) { left--; count++; } };
const writes = sql => /\b(INSERT|UPDATE|DELETE)\b/i.test(sql);
db.get = async (sql, ...args) => { alive(writes(sql)); return get(sql, ...args); };
db.all = async (sql, ...args) => { alive(writes(sql)); return all(sql, ...args); };
db.run = async (sql, ...args) => { alive(true); return run(sql, ...args); };
db.batch = async (...args) => { alive(true); return batch(...args); };
db.query = async (config, ...args) => { alive(writes(config.text ?? config)); return query(config, ...args); };

try {
  const admin = await person('Admin');
  await kit.signIn(admin);
  const [a, b] = [(await ok(admin, '/api/projects', 'POST', { name: 'A' })).id, (await ok(admin, '/api/projects', 'POST', { name: 'B' })).id];
  const bob = await person('Bob', [a, b]), amy = await person('Amy', [a]);
  let n = 0;
  const id = () => `request-${++n}`;
  const card = async () => { const { cardId } = await ok(admin, '/api/cards', 'POST', { requestId: id(), title: `T${n}`, project: a, type: '工作', ownerId: admin.id }); return { cardId, version: (await ok(admin, `/api/cards/${cardId}`)).version }; };
  const ACTIONS = {
    '建卡並指派': async () => [admin, '/api/cards', 'POST', { requestId: id(), title: `N${n}`, project: a, type: '工作', ownerId: bob.id }],
    '卡片移到別的專案': async () => { const { cardId, version } = await card(); return [admin, `/api/cards/${cardId}`, 'PATCH', { version, project: b }]; },
    '交接卡片': async () => { const { cardId, version } = await card(); return [admin, `/api/cards/${cardId}/handover`, 'POST', { version, toId: bob.id, progress: '做完第一步', nextStep: '接著做' }]; },
    '建專案': async () => [admin, '/api/projects', 'POST', { name: id() }],
    '註冊': async () => [null, '/api/join', 'POST', { name: id(), role: '' }],
  };
  const quiet = new Set(['devices']); // 登入裝置的最後使用時間跟動作無關
  const tables = (await all("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'")).map(row => row.name).filter(name => !quiet.has(name));
  const contents = async () => Object.fromEntries(await Promise.all(tables.map(async name => [name, (await all(`SELECT * FROM "${name}"`)).map(({ last_seen_at, ...row }) => JSON.stringify(row)).sort()])));

  for (const [name, prepare] of Object.entries(ACTIONS)) {
    await app.flushBackground();
    const first = await prepare();
    count = 0;
    await ok(...first);
    const steps = count;
    await app.flushBackground();
    if (process.env.SHOW) console.log(name, steps);
    assert.ok(steps > 1, `${name}：要寫好幾次才測得到`);
    for (let step = 0; step < steps; step++) {
      const request = await prepare();
      await app.flushBackground();
      const before = await contents();
      console.error = () => {};
      left = step;
      const { status } = await call(...request);
      await app.flushBackground();
      left = Infinity;
      console.error = error;
      if (status < 300) continue; // 停在回應之後的背景工作
      assert.deepEqual(await contents(), before, `${name}：停在第 ${step + 1} 次寫入，留下做到一半的資料`);
      await ok(...request);
    }
  }

  // 查完訊息、還沒回應時又有人發了一則（以前游標會直接跳過它）
  const { nextCursor } = await ok(amy, '/api/messages?limit=1');
  let between = true;
  db.query = async (config, ...args) => {
    const rows = await query(config, ...args);
    if (between && /from "messages" where \(+"messages"\."seq" > /.test(config.text)) { between = false; await ok(admin, '/api/messages', 'POST', { requestId: id(), project: a, text: '夾在中間' }); }
    return rows;
  };
  const page = await ok(amy, `/api/messages?limit=100&after=${nextCursor}`);
  assert.equal(between, false);
  const next = await ok(amy, `/api/messages?limit=100&after=${page.nextCursor}`);
  assert.deepEqual([...page.items, ...next.items].filter(m => m.text === '夾在中間').length, 1, '游標跳過了一則訊息');
  console.log('atomic-actions-test：全部通過');
} finally { console.error = error; await kit.close(); }
