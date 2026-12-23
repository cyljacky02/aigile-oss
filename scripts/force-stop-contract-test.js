// 強制停止的 3 支 API，和 core.js 用到的心跳、重新接入：回應內容、錯誤代碼、同時寫入。真的跑接入程式的情境在 force-stop-test。
// 用法：node scripts/force-stop-contract-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('force-stop-contract');
const { db, call, ok, fails, person, ai, pushed } = kit;
const A = '預設專案';
try {
  const owner = await person('Owner', [A]), other = await person('Other', [A]);
  const bot = await ai(owner, 'Bot', [A]), idle = await ai(owner, 'Idle', [A]);
  const stop = (someone, target) => [someone, `/api/my-ais/${target.id}/force-stop`, 'POST', {}];
  const resume = (someone, target, body = {}) => [someone, `/api/my-ais/${target.id}/resume`, 'POST', body];
  const ack = someone => [someone, '/api/me/force-stop/ack', 'POST', {}];
  const record = async target => JSON.parse((await db.get('SELECT value FROM app_settings WHERE key = ?', `forcestop:${target.id}`)).value);
  const seen = async target => (await ok(owner, '/api/my-ais')).items.find(item => item.participantId === target.id).forceStop;
  const steady = ({ at, since, reconnectedAt, log, ...rest }) => ({ ...rest, log: log.map(({ at: when, ...item }) => { assert.match(when, /Z$/); return item; }) });

  for (const make of [stop, resume]) {
    await fails(403, 'FORBIDDEN', ...make(bot, bot));
    await fails(404, 'NOT_FOUND', ...make(owner, { id: 'nope' }));
    await fails(404, 'NOT_FOUND', ...make(owner, other));
    await fails(403, 'FORBIDDEN', ...make(other, bot));
  }
  await fails(403, 'FORBIDDEN', ...ack(owner));
  assert.deepEqual(await ok(...resume(owner, bot)), { forceStop: null }, '沒停過');
  assert.deepEqual(await ok(...ack(bot)), { ok: true });
  assert.equal(await db.get('SELECT 1 FROM app_settings WHERE key = ?', `forcestop:${bot.id}`), null, '沒停過就不寫');

  // 有開著的視窗、最近還在線上：記下電腦與資料夾，視窗一起關
  const now = Date.now();
  await db.run('UPDATE participants SET standby_at = ?, last_seen_at = ? WHERE id = ?', now, now, bot.id);
  await db.run("INSERT INTO launchers (id, owner_id, name, token_hash, created_at) VALUES ('pc', ?, 'Office PC', 'h', ?)", owner.id, now);
  for (const [id, status, hash, at] of [['old', 'opened', 'x', now - 5000], ['new', 'opened', 'x', now], ['nohash', 'opened', null, now - 9000], ['failed', 'failed', 'x', now + 1]])
    await db.run('INSERT INTO launcher_jobs (id, launcher_id, owner_id, ai_id, agent, folder, tool, status, stop_hash, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)', id, 'pc', owner.id, bot.id, 'a', `/work/${id}`, 't', status, hash, at, at);
  pushed();
  const stopped = await ok(...stop(owner, bot));
  assert.deepEqual(steady(stopped.forceStop), { state: 'stopping', byName: 'Owner', beats: 0, waitMin: 1, log: [{ kind: 'stop', byName: 'Owner', pc: 'Office PC', folder: '/work/new' }] });
  assert.deepEqual(pushed('doorbell').map(item => item.ids), [[bot.id]]);
  assert.equal((await db.get('SELECT standby_at FROM participants WHERE id = ?', bot.id)).standby_at, 0);
  const closing = (await db.all('SELECT id FROM launcher_jobs WHERE stop_requested_at IS NOT NULL AND wrap_requested_at IS NOT NULL ORDER BY id')).map(row => row.id);
  assert.deepEqual(closing, ['new', 'old']);
  assert.deepEqual(steady((await ok(...stop(owner, bot))).forceStop), steady(stopped.forceStop), '已經停了：回原本的');
  assert.equal((await record(bot)).log.length, 1);

  // 心跳照數，確認之後就不再寫
  const watcher = { ...bot, headers: { 'X-Aigile-Source': 'watcher' } };
  const count = () => ok(watcher, '/api/notifications/count');
  await ok(bot, '/api/notifications/count');
  assert.equal((await record(bot)).beats, 0, '只有接入程式的查詢才算心跳');
  assert.ok((await count()).stop.at);
  await count();
  assert.equal((await record(bot)).beats, 2);
  assert.ok((await record(bot)).firstBeatAt > 0);
  await Promise.all([ok(...ack(bot)), ok(...ack(bot))]);
  assert.deepEqual((await record(bot)).log.map(item => item.kind), ['stop', 'ack']);
  await count();
  assert.equal((await record(bot)).beats, 2);
  assert.equal((await seen(bot)).state, 'stopped');

  // 恢復：way 只認 launcher
  assert.deepEqual(steady((await ok(...resume(owner, bot, { way: 'launcher' }))).forceStop).log.at(-1), { kind: 'resume', byName: 'Owner', way: 'launcher' });
  assert.deepEqual(steady((await ok(...resume(owner, bot))).forceStop).log.length, 3, '已經恢復：不再記');
  await ok(...stop(owner, bot));
  assert.equal((await ok(...resume(owner, bot, { way: 'x' }))).forceStop.log.at(-1).way, 'command');
  assert.equal((await count()).stop ?? null, null);

  // 很久沒上線：直接算已停；舊版接入程式一直送心跳：標出來
  await db.run('UPDATE participants SET standby_at = 0, last_seen_at = 0 WHERE id = ?', idle.id);
  const quiet = await ok(...stop(owner, idle));
  assert.deepEqual([quiet.forceStop.state, quiet.forceStop.log[0].pc, quiet.forceStop.log[0].folder], ['stopped', '', '']);
  await db.run('UPDATE app_settings SET value = ? WHERE key = ?', JSON.stringify({ ...await record(idle), firstBeatAt: Date.now() - 60_000 }), `forcestop:${idle.id}`);
  assert.equal((await seen(idle)).state, 'ignored');
  // 重新接入＝解除
  await ok(idle, '/api/me/watcher-env');
  assert.deepEqual([(await record(idle)).on, (await record(idle)).log.at(-1).kind], [false, 'reconnect']);
  // 紀錄最多 20 筆；內容壞掉當成沒停過
  for (let i = 0; i < 12; i++) { await ok(...stop(owner, bot)); await ok(...resume(owner, bot)); }
  assert.equal((await record(bot)).log.length, 20);
  await db.run('UPDATE app_settings SET value = ? WHERE key = ?', '{broken', `forcestop:${bot.id}`);
  assert.equal(await seen(bot), null);
  assert.equal((await ok(...stop(owner, bot))).forceStop.log.length, 1);

  // 讀完到寫入之間被別人改過：重讀再寫，不蓋掉
  const run = db.run;
  let raced = false;
  db.run = async (sql, ...args) => {
    if (!raced && sql.startsWith('UPDATE app_settings SET value = ? WHERE key = ? AND value = ?')) {
      raced = true;
      await run('UPDATE app_settings SET value = ? WHERE key = ?', JSON.stringify({ ...await record(bot), beats: 9 }), `forcestop:${bot.id}`);
    }
    return run(sql, ...args);
  };
  const batch = db.batch;
  db.batch = async (statements, ...rest) => {
    const index = statements.findIndex(([sql]) => sql.startsWith('UPDATE app_settings SET value = ? WHERE key = ? AND value = ?'));
    if (!raced && index >= 0) {
      raced = true;
      await run('UPDATE app_settings SET value = ? WHERE key = ?', JSON.stringify({ ...await record(bot), beats: 9 }), `forcestop:${bot.id}`);
    }
    return batch(statements, ...rest);
  };
  await ok(...ack(bot));
  Object.assign(db, { run, batch });
  assert.ok(raced);
  assert.deepEqual([(await record(bot)).beats, (await record(bot)).ackAt > 0], [9, true]);

  // 停用的 AI
  await call(owner, `/api/my-ais/${idle.id}`, 'DELETE');
  if ((await db.get('SELECT status FROM participants WHERE id = ?', idle.id)).status === 'active') await db.run("UPDATE participants SET status = 'disabled' WHERE id = ?", idle.id);
  await ok(owner, '/api/me', 'PATCH', { avatar: 'O' });
  const gone = (await db.get('SELECT status FROM participants WHERE id = ?', idle.id)).status;
  await fails(gone === 'deleted' ? 404 : 409, gone === 'deleted' ? 'NOT_FOUND' : 'AI_DISABLED', ...stop(owner, idle));
  console.log('force-stop-contract-test：全部通過');
} catch (error) {
  console.error('force-stop-contract-test 失敗：', error.stack);
  process.exitCode = 1;
} finally {
  await kit.close();
}
