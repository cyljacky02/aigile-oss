// 啟動器：重開機後的「已在執行」、網頁給帶一次性碼的指令直接配對、已配對電腦重跑不用碼
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { startKit } from './browser-kit.js';

const run = promisify(execFile);
const kit = await startKit('launcher-otp');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-launcher-otp-'));
try {
  const call = async (token, route, method = 'GET', body) => {
    const r = route === '/api/launcher/poll' ? await fetch(kit.BASE+route,{headers:{Authorization:'Bearer '+token,'X-Aigile-Local-Consent':'1'}}).then(async x=>({status:x.status,body:await x.json()})) : await kit.call(token, route, method, body);
    assert.ok(r.status < 300, route + ': ' + r.status + ' ' + (r.body?.error?.message || ''));
    return r.body;
  };
  const owner = await call(null, '/api/join', 'POST', { name: 'Owner', role: 'PO' });
  const other = await call(null, '/api/join', 'POST', { name: 'Other', role: 'PG' });
  const ai = await call(owner.token, '/api/my-ais', 'POST', { projects: ['預設專案'], roleKey: 'PG', role: 'PG', name: 'Runner', duties: 't', style: 't', autonomy: 't', mustConfirm: 't', handoff: 't' });
  const pkg = path.resolve('packages/aigile-launcher');
  const home = path.join(root, 'launcher');
  // 開機自動啟動寫到暫存資料夾，絕不寫進真的「啟動」資料夾
  const env = { ...process.env, AIGILE_LAUNCHER_HOME: home, AIGILE_LAUNCHER_AUTOSTART_DIR: path.join(root, 'autostart'), AIGILE_LAUNCHER_NO_LAUNCHCTL: '1' };
  const cli = (cwd, ...args) => run(process.execPath, [path.join(pkg, 'bin/aigile-launcher.mjs'), ...args, '--no-daemon'], { cwd, env });
  fs.mkdirSync(path.join(root, 'work'));
  const work = fs.realpathSync(path.join(root, 'work'));

  // C：沒配對過又沒帶碼 → 叫人回網頁拿含 --otp 的指令
  await assert.rejects(cli(work, kit.BASE), e => e.stderr.includes('配對指令'));

  // C：網頁發一次性碼，格式 8 碼、只存雜湊
  const issued = await call(owner.token, '/api/launcher/otp', 'POST');
  assert.match(issued.otp, /^[A-HJKMNP-Z2-9]{8}$/);
  assert.ok(Date.parse(issued.expiresAt) - Date.now() > 9 * 60_000);
  assert.deepEqual(await call(owner.token, '/api/launcher/otp/status', 'POST', { otp: issued.otp }), { used: false, expired: false });
  assert.equal((await kit.call(other.token, '/api/launcher/otp/status', 'POST', { otp: issued.otp })).status, 404, '別人查不到我的碼');
  assert.equal((await kit.call(ai.token, '/api/launcher/otp', 'POST')).status, 403, 'AI 不能發碼');

  // 打錯碼：回 INVALID_PAIR_CODE
  const wrong = await kit.call(null, '/api/launcher/pair', 'POST', { otp: 'AAAAAAAA', workspace: work, name: 'x' });
  assert.equal(wrong.body.error.code, 'INVALID_PAIR_CODE');

  // 過期碼：電腦端給中文說明
  const stale = await call(owner.token, '/api/launcher/otp', 'POST');
  kit.sql('UPDATE launcher_pair_codes SET expires_at = 1 WHERE code = ?', createHash('sha256').update(stale.otp).digest('hex'));
  await assert.rejects(cli(work, kit.BASE, '--otp', stale.otp), e => e.stderr.includes('已過期'));
  assert.equal((await call(owner.token, '/api/launcher/otp/status', 'POST', { otp: stale.otp })).expired, true);

  // 帶碼配對：電腦直接配好、登記資料夾，網頁輪詢看到配上哪台
  const paired = await cli(work, kit.BASE, '--otp', issued.otp.toLowerCase());
  assert.match(paired.stdout, /已配對/);
  const cfg = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  const st = await call(owner.token, '/api/launcher/otp/status', 'POST', { otp: issued.otp });
  assert.equal(st.used, true);
  assert.equal(st.launcherId, cfg.launcherId);
  assert.equal(st.folder, work);
  assert.ok(fs.readdirSync(path.join(root, 'autostart')).length === 1, '開機自動啟動已寫進暫存資料夾');
  let state = await call(owner.token, '/api/launcher');
  assert.deepEqual(state.launchers.map(l => l.folders), [[work]]);
  assert.equal(state.ais[ai.participantId].registered, false, '配對不自動綁 AI、不自動開視窗');
  assert.equal((await call(cfg.token, '/api/launcher/poll')).jobs.length, 0);

  // 同一組碼不能再用
  await assert.rejects(cli(work, kit.BASE, '--otp', issued.otp), e => e.stderr.includes('已用過'));

  // 已配對的電腦在別的資料夾重跑不用碼，沿用同一台
  const second = path.join(root, 'second');
  fs.mkdirSync(second);
  const rerun = await cli(fs.realpathSync(second), kit.BASE);
  assert.match(rerun.stdout, /已連上/);
  state = await call(owner.token, '/api/launcher');
  assert.equal(state.launchers.length, 1);
  assert.ok(state.launchers[0].folders.includes(fs.realpathSync(second)));
  // 已配對的電腦帶新碼重跑也沿用原紀錄，不多一台
  const again = await call(owner.token, '/api/launcher/otp', 'POST');
  await cli(work, kit.BASE, '--otp', again.otp);
  assert.equal((await call(owner.token, '/api/launcher')).launchers.length, 1);

  // A：近期有心跳、或強制停止後仍在送心跳，按啟動都直接進入本機核准流程
  const target = { launcherId: cfg.launcherId, folder: work, tool: 'claude' };
  const launchPath = '/api/my-ais/' + ai.participantId + '/launch';
  const ignoredAt = Date.now() - 120_000;
  kit.sql('INSERT INTO app_settings (key, value) VALUES (?, ?)', 'forcestop:' + ai.participantId,
    JSON.stringify({ on: true, at: ignoredAt, firstBeatAt: ignoredAt, beats: 3 }));
  const launch = await call(owner.token, launchPath, 'POST', target);
  assert.equal(launch.job.status, 'pending', '不需要另外確認');
  kit.sql('DELETE FROM app_settings WHERE key = ?', 'forcestop:' + ai.participantId);
  kit.sql('UPDATE participants SET last_seen_at = 0 WHERE id = ?', ai.participantId);
  await call(cfg.token, '/api/launcher/jobs/' + launch.job.id + '/approval/claim', 'POST');
  await call(cfg.token, '/api/launcher/jobs/' + launch.job.id + '/approval/accept', 'POST', {generation:state.launchers[0].folderUsage.find(f=>f.folder===work).generation});
  await call(cfg.token, '/api/launcher/jobs/' + launch.job.id + '/ack', 'POST', { status: 'opened' });
  kit.sql("UPDATE launcher_jobs SET setup_claimed_at = ?, stop_hash = 'fixture' WHERE id = ?", Date.now(), launch.job.id);
  state = await call(owner.token, '/api/launcher');
  assert.equal(state.ais[ai.participantId].running, true);
  // 視窗還開著再按啟動也照樣送出（隨即取消，不影響後面的檢查）
  const openAgain = await call(owner.token, launchPath, 'POST', target);
  assert.equal(openAgain.job.status, 'pending');
  await call(owner.token, launchPath + '/' + openAgain.job.id, 'DELETE');

  // A：重開機、啟動器還沒連回來 → 不算在執行，按下去回「電腦離線」而不是「已在執行」
  kit.sql('UPDATE launchers SET last_seen_at = 1 WHERE id = ?', cfg.launcherId);
  state = await call(owner.token, '/api/launcher');
  assert.equal(state.ais[ai.participantId].running, false);
  assert.equal(state.ais[ai.participantId].launcherOnline, false);
  assert.equal((await kit.call(owner.token, '/api/my-ais/' + ai.participantId + '/launch', 'POST', {})).body.error.code, 'LAUNCHER_OFFLINE');

  // A：啟動器連回來，舊視窗紀錄檔比開機早（pid 可能被別的程序重用）→ 回報已關；有 session 金鑰的視窗也關得掉
  const windows = path.join(home, 'windows');
  fs.mkdirSync(windows, { recursive: true });
  const stale_window = path.join(windows, launch.job.id);
  fs.writeFileSync(stale_window, String(process.pid));
  fs.utimesSync(stale_window, new Date(0), new Date(0));
  const { pollOnce } = await import(pathToFileURL(path.join(pkg, 'src/launcher-core.js')).href);
  await pollOnce({ home, spawnTerminal: () => assert.fail('unexpected launch') });
  assert.equal(fs.existsSync(stale_window), false);
  state = await call(owner.token, '/api/launcher');
  assert.equal(state.ais[ai.participantId].running, false);
  assert.equal(state.ais[ai.participantId].launcherOnline, true);
  const relaunch = await call(owner.token, '/api/my-ais/' + ai.participantId + '/launch', 'POST', {});
  assert.equal(openAgain.job.status, 'pending');

  // 開機後才寫的紀錄檔、程序還活著 → 不能被當成已關
  await call(cfg.token, '/api/launcher/jobs/' + relaunch.job.id + '/approval/claim', 'POST');
  await call(cfg.token, '/api/launcher/jobs/' + relaunch.job.id + '/approval/accept', 'POST', { generation: state.launchers[0].folderUsage.find(f => f.folder === work).generation });
  await call(cfg.token, '/api/launcher/jobs/' + relaunch.job.id + '/ack', 'POST', { status: 'opened' });
  kit.sql('UPDATE launcher_jobs SET setup_claimed_at = ? WHERE id = ?', Date.now(), relaunch.job.id);
  fs.writeFileSync(path.join(windows, relaunch.job.id), String(process.pid));
  await pollOnce({ home, spawnTerminal: () => assert.fail('unexpected launch') });
  assert.equal((await call(owner.token, '/api/launcher')).ais[ai.participantId].running, true);

  // 啟動器版本範圍包含這版 CLI
  const health = await call(null, '/api/health');
  assert.equal(health.launcherVersions.max, JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8')).version);
  // 舊的「終端機給碼→回網頁輸入」端點已拿掉
  for (const route of ['/api/launcher/browser-request', '/api/launcher/browser-result']) assert.equal((await kit.call(null, route, 'POST', {})).status, 404, route);
  for (const route of ['/api/launcher/browser-preview', '/api/launcher/pair-code']) assert.equal((await kit.call(owner.token, route, 'POST', {})).status, 404, route);
  console.log('Launcher reboot state, OTP pairing and paired rerun passed');
} finally {
  await kit.stop();
  fs.rmSync(root, { recursive: true, force: true });
}
