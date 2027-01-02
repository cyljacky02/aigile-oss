// 排程：每十分鐘跑一次的工作各在什麼時候做、一項失敗影響誰、還原備份中、好幾台伺服器一起跑。
// 用法：node scripts/schedule-contract-test.js
import assert from 'node:assert/strict';
import { createApp } from '../src/core.ts';
import { dbStorage } from '../src/storage-db.ts';
import { contractKit } from './contract-kit.mjs';

const RealDate = Date; let ahead = 0; const later = ms => { ahead += ms; }, MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
globalThis.Date = class extends RealDate { constructor(...args) { if (args.length) super(...args); else super(RealDate.now() + ahead); } static now() { return RealDate.now() + ahead; } };
/** 跳到下一個台灣時間幾點幾分 */
const goTo = (hour, minute) => { const at = new Date(); at.setUTCHours(hour - 8, minute, 0, 0); while (at.getTime() <= Date.now()) at.setTime(at.getTime() + DAY); later(at.getTime() - Date.now()); };
const A = '預設專案', kit = await contractKit('schedule'), { db, ok, person, note } = kit;
const server = (config = {}, more = {}) => createApp({ db: { ...db, ...more }, storage: dbStorage(db), docText: '', config: { openJoin: '1', rateLimitPerMin: '100000', teamCacheMs: '0', ...config } });
const textOf = sql => String(sql.text ?? sql), dueAt = async name => (await db.get('SELECT value FROM app_settings WHERE key = ?', `sched_at:${name}`))?.value ?? null;

try {
  goTo(12, 0); const boss = await kit.signIn(await person('Boss', [A])), amy = await person('Amy', [A]); let n = 0;
  /** 驗收滿 8 天、可以封存的卡 */
  const finished = async () => { const { cardId } = await ok(boss, '/api/cards', 'POST', { requestId: `f${++n}`, title: `Done ${n}`, project: A }); const old = new Date(Date.now() - 8 * DAY).toISOString(), title = `Done ${n}`; await db.run("UPDATE cards SET status = '已完成', verified_by = ?, verified_at = ?, done_at = ?, updated_at = ? WHERE title = ?", boss.id, old, old, old, title); return async () => (await db.get('SELECT status FROM cards WHERE title = ?', title)).status === '已封存'; };
  const app = server(), run = (options, on = app) => on.runScheduled(options);

  // ---------- 重的工作一小時一次，啟動那次一定做 ----------
  const one = await finished(), first = await run({ force: true }); note('first run', first); assert.deepEqual(Object.keys(first).toSorted(), ['cardsArchived', 'cloudSteps', 'documentsIndexed', 'documentsMoved', 'documentsRemoved', 'filesCleaned', 'flowQa', 'flowRuns', 'flowTimeouts', 'messagesPurged', 'pendingAutoAcked', 'projectsPurged', 'proposalsExpired']); assert.equal(first.cardsArchived, 1); assert.ok(await one()); assert.deepEqual([Number(await dueAt('archive')) > Date.now() - MINUTE, Number(await dueAt('flow-remind')) > Date.now() - MINUTE], [true, true]);
  const two = await finished(); later(59 * MINUTE); assert.equal((await run()).cardsArchived, 0); assert.equal(await two(), false); later(2 * MINUTE); assert.equal((await run()).cardsArchived, 1); assert.ok(await two());
  const three = await finished(); assert.equal((await run({ force: true })).cardsArchived, 1, '啟動那次不看時間'); assert.ok(await three());
  // 三台同時：只有一台做重的
  for (let i = 0; i < 4; i++) await finished(); later(61 * MINUTE); const before = await dueAt('archive'), archived = (await Promise.all([server(), server(), server()].map(each => run({}, each)))).map(({ cardsArchived }) => cardsArchived); assert.deepEqual(archived.toSorted(), [0, 0, 4]); assert.notEqual(await dueAt('archive'), before);
  // 間隔可以設；0 是每次都做、不記時間
  await finished(); const always = server({ scheduleHeavyMs: '0' }), kept = await dueAt('archive'); assert.equal((await run({}, always)).cardsArchived, 1); assert.equal(await dueAt('archive'), kept); await finished(); const short = server({ scheduleHeavyMs: String(5 * MINUTE) }); later(4 * MINUTE); assert.equal((await run({}, short)).cardsArchived, 0); later(2 * MINUTE); assert.equal((await run({}, short)).cardsArchived, 1); await finished(); later(6 * MINUTE); assert.equal((await run({}, server({ scheduleHeavyMs: '' }))).cardsArchived, 0, '空的是沒設，照一小時'); await db.run("UPDATE app_settings SET value = 'broken' WHERE key = 'sched_at:archive'"); assert.equal((await run()).cardsArchived, 1, '時間壞掉就照做'); await db.run("DELETE FROM app_settings WHERE key LIKE 'sched_at:%'"); await run();

  // ---------- 凌晨三點整理沒人確認的通知 ----------
  const pending = async () => Number((await db.get("SELECT COUNT(*) AS n FROM notifications WHERE status = 'pending' AND recipient_id = ?", amy.id)).n), notify = async () => { await ok(boss, '/api/messages', 'POST', { project: A, text: 'x', requestId: `n${++n}`, recipientIds: [amy.id] }); await db.run("UPDATE notifications SET created_at = '2020-01-01T00:00:00Z' WHERE status = 'pending'"); };
  await notify(); assert.equal(await pending(), 1); for (const [hour, minute, done] of [[2, 59, false], [3, 0, true], [3, 9, false], [15, 5, false], [2, 59, false], [9, 30, true], [15, 5, false], [3, 10, true]]) { if (!await pending()) await notify(); goTo(hour, minute); const { pendingAutoAcked } = await run(); assert.deepEqual([pendingAutoAcked > 0, await pending() === 0], [done, done], `${hour}:${minute}`); } if (!await pending()) await notify(); assert.ok(await app.autoAckPending(true) > 0, '可以指定馬上做');

  // ---------- 好幾台伺服器：一個時段只有一台做，那台停了由別台接手 ----------
  const TEN = 10 * MINUTE, tick = each => each.runScheduled({ everyMs: TEN }), did = results => results.map(result => !result.skipped), three3 = [server(), server(), server()]; await db.run("DELETE FROM app_settings WHERE key = 'sched_at:run'"); later(TEN);
  assert.equal(did(await Promise.all(three3.map(tick))).filter(Boolean).length, 1, '同時只有一台'); assert.deepEqual(await tick(three3[0]), { skipped: 'done-by-another-server' });
  let turns = 0; for (let i = 0; i < 6; i++) { later(TEN / 2); const [done] = did([await tick(three3[i % 2])]); turns += done; } assert.equal(turns, 3, '兩台錯開五分鐘，三十分鐘還是只做三次');
  later(TEN - 1000); assert.ok(!(await tick(three3[2])).skipped, '別台停了，下個時段換它；計時器早一點也算'); assert.ok(!(await three3[1].runScheduled({ force: true, everyMs: TEN })).skipped, '啟動那次一定做'); assert.ok((await tick(three3[2])).skipped, '啟動那次也算做過');

  // 有一台的時鐘曾經快了一年：不能等到明年。只快一點點的照算
  const clock = ms => db.run("UPDATE app_settings SET value = ? WHERE key IN ('sched_at:run', 'sched_at:archive')", String(Date.now() + ms)); await clock(365 * DAY); await finished(); const healed = await tick(three3[0]); assert.ok(!healed.skipped); assert.ok(healed.cardsArchived > 0); await clock(2 * MINUTE); assert.ok((await tick(three3[1])).skipped);

  // ---------- 還原備份中：整個不做 ----------
  await db.run("INSERT INTO app_settings (key, value) VALUES ('restore_state', ?)", JSON.stringify({ by: boss.id })); const waiting = await finished().catch(() => null); assert.deepEqual(await run({ force: true }), { skipped: 'restore-in-progress' }); await db.run("DELETE FROM app_settings WHERE key = 'restore_state'"); assert.equal(waiting, null);
  // 做到一半有人開始還原：之後的寫入擋下，不會寫進還原中的資料
  await finished(); let started = false; const racing = server({}, { query: async (sql, values) => { const row = await db.query(sql, values); if (!started && (values ?? sql.values)?.includes('restore_state')) { started = true; await db.run("INSERT INTO app_settings (key, value) VALUES ('restore_state', ?)", JSON.stringify({ by: boss.id })); } return row; } }); const { error } = console; console.error = () => {}; const raced = await run({ force: true }, racing).catch(problem => problem.code ?? problem.message); console.error = error; assert.equal(typeof raced, 'string', '整個停下來');  assert.ok(started); assert.equal(Number((await db.get("SELECT COUNT(*) AS n FROM cards WHERE status = '已完成'")).n), 1, '沒封存'); await db.run("DELETE FROM app_settings WHERE key = 'restore_state'");

  // ---------- 一項失敗 ----------
  /** 遇到這個寫入就失敗 */
  const failing = async pattern => { let hit = 0; const fail = text => { if (pattern.test(text)) { hit++; throw new Error('disk full'); } }, { error: log } = console, logged = []; console.error = (...args) => logged.push(args.map(String).join(' ').slice(0, 40)); const broken = server({}, { get: (sql, ...args) => { fail(textOf(sql)); return db.get(sql, ...args); }, all: (sql, ...args) => { fail(textOf(sql)); return db.all(sql, ...args); }, run: (sql, ...args) => { fail(textOf(sql)); return db.run(sql, ...args); }, query: (sql, args) => { fail(textOf(sql)); return db.query(sql, args); }, batch: (list, ...more) => { for (const [sql] of list) fail(textOf(sql)); return db.batch(list, ...more); } }); const result = await run({ force: true }, broken).catch(problem => `stopped: ${problem.message.slice(0, 20)}`); console.error = log; assert.ok(hit, String(pattern)); return { result, logged }; };
  // 流程和雲端 AI 的失敗只記下來，其他照做；封存、清除這些失敗就停，下次再來
  const flows = await failing(/flow_runs|flow_deliveries|flow_jobs/); assert.deepEqual(flows.logged, ['flow runs failed: disk full']); assert.equal(flows.result.flowRuns, 0); assert.equal(flows.result.cardsArchived, 1); const files = await failing(/delete from "review_/); assert.match(String(files.result), /^stopped/); const proposals = await failing(/avatar_proposals|"dms"|dm_/); assert.deepEqual([proposals.result.proposalsExpired, proposals.logged], [0, []]);
  console.log('schedule-contract-test：全部通過');
} finally { await kit.close(); }
