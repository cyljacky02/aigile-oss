// 強制停止：真的跑接入程式＋等待腳本，下「強制停止」後兩支自己結束；不叫醒、恢復、舊版、重新接入、只有主人
// 按鈕和確認框在 web/e2e/my-ai.spec.ts。用法：node scripts/force-stop-test.js
import './test-home.mjs';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { startKit, until } from './browser-kit.js';

const kit = await startKit('force-stop');
const procs = [];
try {
  const { call, get, dir, BASE } = kit;
  const ok = async (token, route, method, body) => { const r = await call(token, route, method, body); assert.ok(r.status < 300, route + '：' + r.status + ' ' + (r.body?.error?.message || '')); return r.body; };
  const owner = await ok(null, '/api/join', 'POST', { name: 'Owner', role: 'PO' });
  const project = (await ok(owner.token, '/api/projects')).items[0];
  const make = name => ok(owner.token, '/api/my-ais', 'POST', { projects: [project.id], roleKey: 'PG', role: '程式開發', name, duties: 't', style: 't', autonomy: 't', mustConfirm: 't', handoff: 't' });
  const ai = await make('小程'), id = ai.participantId;
  const home = path.join(dir, 'aihome'), agent = path.join(home, '.aigile', 'PG_T'), tokenFile = path.join(agent, '.token');
  fs.mkdirSync(agent, { recursive: true });
  fs.writeFileSync(tokenFile, ai.token);
  const env = { ...process.env, AIGILE_BASE: BASE, AIGILE_ME: id, AIGILE_TOKEN_FILE: tokenFile, AIGILE_TOKEN: '', WAKE_CMD: 'echo WAKE', HEARTBEAT_MIN: '0.03',
    BELL_FILE: path.join(agent, 'bell.json'), PID_FILE: path.join(agent, 'watcher.pid') };
  const run = (args, cwd = process.cwd()) => {
    const p = spawn(process.execPath, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    p.out = ''; p.stdout.on('data', d => { p.out += d; }); p.stderr.on('data', d => { p.out += d; });
    procs.push(p); return p;
  };
  const watcher = run([path.resolve('public/watcher.mjs')]);
  await until(() => fs.existsSync(env.BELL_FILE), 8000, 'watcher 起來');

  const state = async () => (await ok(owner.token, '/api/my-ais')).items.find(x => x.participantId === id).forceStop;

  // 1 主人按強制停止
  await ok(owner.token, `/api/my-ais/${id}/force-stop`, 'POST', {});
  // 3 這裡沒有即時門鈴：接入程式下一次保底心跳收到停止，自己結束
  await until(() => watcher.exitCode !== null, 20000, 'watcher 自己結束：' + watcher.out.slice(-400));
  assert.match(watcher.out, /按了強制停止/);
  assert.ok(JSON.parse(fs.readFileSync(env.BELL_FILE, 'utf8')).stopped, '門鈴檔記下停止');
  assert.equal((await state()).byName, 'Owner');
  // 停止中：有人 @ 它也回 0 筆
  await ok(owner.token, '/api/messages', 'POST', { requestId: 'force-stop-pending', project: project.id, text: '@小程 在嗎', recipientIds: [id], replyFrom: [id] });
  const c = await ok(ai.token, '/api/notifications/count?wake=1', 'GET');
  assert.equal(c.pending, 0); assert.ok(c.stop?.at);
  // 等待腳本啟動就結束（exit 52）
  const wait = run([path.resolve('public/aigile-wait.mjs'), '--agent', 'PG_T'], home);
  await until(() => wait.exitCode !== null, 20000, '等待腳本結束：' + wait.out);
  assert.equal(wait.exitCode, 52, wait.out); assert.match(wait.out, /STOPPED/);
  const record = () => JSON.parse(get('SELECT value FROM app_settings WHERE key = ?', 'forcestop:' + id).value);
  assert.deepEqual(record().log.map(x => x.kind).filter(k => k === 'stop' || k === 'ack'), ['stop', 'ack'], '紀錄：停止、接入程式收到');
  // 4 恢復
  await ok(owner.token, `/api/my-ais/${id}/resume`, 'POST', {});
  assert.ok(!(await ok(ai.token, '/api/notifications/count', 'GET')).stop, '恢復後不再回 stop');
  // 5 舊版接入程式：只查未讀數、不回確認 → 標成還在送心跳
  await ok(owner.token, `/api/my-ais/${id}/force-stop`, 'POST', {});
  await call(ai.token, '/api/notifications/count', 'GET');
  kit.sql('UPDATE app_settings SET value = ? WHERE key = ?', JSON.stringify({ ...record(), on: true, ackAt: 0, beats: 3, firstBeatAt: Date.now() - 60_000 }), 'forcestop:' + id);
  assert.equal((await state()).state, 'ignored');
  // 6 在電腦上重跑接入指令＝解除
  await ok(ai.token, '/api/me/watcher-env', 'GET');
  await ok(ai.token, '/api/me', 'GET');
  assert.equal(record().on, false, '重新接入後解除');

  // 同時收到心跳、停止確認與恢復，較早的寫入不能蓋掉恢復或重複記錄確認。
  await ok(owner.token, `/api/my-ais/${id}/force-stop`, 'POST', {});
  const heartbeats = Array.from({ length: 6 }, async () => {
    const response = await fetch(BASE + '/api/notifications/count', {
      headers: { Authorization: 'Bearer ' + ai.token, 'X-Aigile-Source': 'watcher' },
    });
    assert.equal(response.status, 200);
    await response.json();
  });
  await Promise.all([
    ...heartbeats,
    ok(ai.token, '/api/me/force-stop/ack', 'POST'),
    ok(ai.token, '/api/me/force-stop/ack', 'POST'),
    ok(owner.token, `/api/my-ais/${id}/resume`, 'POST', {}),
  ]);
  const saved = JSON.parse(get("SELECT value FROM app_settings WHERE key = ?", 'forcestop:' + id).value);
  assert.equal(saved.on, false, '恢復後不會被同時的心跳蓋掉');
  assert.equal(saved.log.at(-1).kind, 'resume');
  assert.ok(saved.log.slice(saved.log.findLastIndex(x => x.kind === 'stop')).filter(x => x.kind === 'ack').length <= 1);

  // 7 只有主人能停
  const other = await ok(owner.token, '/api/my-ais', 'POST', { projects: [project.id], roleKey: 'PG', role: '程式開發', name: '小寫', duties: 't', style: 't', autonomy: 't', mustConfirm: 't', handoff: 't' });
  await ok(owner.token, `/api/my-ais/${other.participantId}/force-stop`, 'POST', {});
  await ok(owner.token, `/api/my-ais/${id}/force-stop`, 'POST', {});
  await ok(owner.token, `/api/my-ais/${id}/resume`, 'POST', {});
  assert.equal(JSON.parse(get('SELECT value FROM app_settings WHERE key = ?', 'forcestop:' + id).value).on, false, '恢復一隻');
  assert.equal(JSON.parse(get('SELECT value FROM app_settings WHERE key = ?', 'forcestop:' + other.participantId).value).on, true, '另一隻保持停止');
  assert.equal((await call(other.token, `/api/my-ais/${id}/force-stop`, 'POST', {})).status, 403, 'AI 不能停別的 AI');
  const stranger = await ok(null, '/api/join', 'POST', { name: 'SeparateOwner', role: 'PO' });
  assert.equal((await call(stranger.token, `/api/my-ais/${id}/force-stop`, 'POST', {})).status, 403, '另一位人類也不能停止別人的 AI');
  console.log('force-stop-test：全部通過');
} finally {
  for (const p of procs) if (p.exitCode === null) p.kill();
  await kit.stop();
}
