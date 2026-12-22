// Real server.js + real watcher.mjs processes over the live channel. WAKE_CMD appends to a file, so any model wake is visible.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import net from 'node:net'; import { spawn } from 'node:child_process';
const root = path.resolve(import.meta.dirname, '../..'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-e2e-'));
const port = await new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); }), BASE = `http://127.0.0.1:${port}`;
const env = { ...process.env, HOME: dir, DATA_DIR: path.join(dir, 'data'), AIGILE_TEST_PROJECTS: '1', OPEN_JOIN: '1', RATE_LIMIT_PER_MIN: '100000' };
delete env.DATABASE_URL; delete env.AIGILE_TEST_PG_URL;
let slog = ''; const kids = [];
const start = () => { const p = spawn(process.execPath, ['server.js', '-p', String(port), '--host', '127.0.0.1'], { cwd: root, env }); p.stdout.on('data', d => slog += d); p.stderr.on('data', d => slog += d); kids.push(p); return p; };
const until = async (f, ms = 30000) => { const t = performance.now(); while (performance.now() - t < ms) { try { const v = await f(); if (v) return Math.round(performance.now() - t); } catch {} await new Promise(r => setTimeout(r, 10)); } return null; };
const call = async (t, p, method = 'GET', body) => { const r = await fetch(BASE + encodeURI(p), { method, headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: `Bearer ${t}` } : {}) }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
const R = {};
try {
  let srv = start(); if (!await until(async () => (await fetch(BASE + '/api/version').catch(() => fetch(BASE))).status < 500)) throw Error('server: ' + slog);
  const me = (await call('', '/api/join', 'POST', { name: 'Owner', role: 'PO' })).body, PJ = '預設專案'; if (!me.token) throw Error(JSON.stringify(me));
  const a = (await call(me.token, '/api/my-ais', 'POST', { projects: [PJ], roleKey: 'PG', role: 'PG', name: 'Bot', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' })).body, wd = path.join(dir, 'work');
  // the platform itself says what this agent folder is called
  const agent = (await call(a.token, '/api/me/watcher-env')).body.agent, ad = path.join(wd, '.aigile', agent), wakes = path.join(dir, 'wakes'); fs.mkdirSync(ad, { recursive: true });
  fs.writeFileSync(path.join(ad, '.token'), a.token); fs.writeFileSync(path.join(ad, 'watcher.env'), 'SKILL_TOOL=claude\n'); fs.writeFileSync(wakes, '');
  const skill = v => [{ path: 'SKILL.md', text: `---\nname: demo\ndescription: d\n---\nversion ${v}\n` }, { path: 'ref/a.md', text: 'a'.repeat(5000) }];
  const disk = () => { try { return Number(/version (\d+)/.exec(fs.readFileSync(path.join(wd, '.claude/skills/demo/SKILL.md'), 'utf8'))[1]); } catch { return 0; } };
  const publish = v => call(me.token, `/api/projects/${PJ}/skills`, 'POST', { files: skill(v) }), approve = () => call(me.token, `/api/my-ais/${a.participantId}/skills/approve`, 'POST', {});
  const state = async () => (await call(me.token, `/api/my-ais/${a.participantId}/skills/delivery`)).body.state;
  let wlog = ''; const watch = () => { const p = spawn(process.execPath, [path.join(root, 'public/watcher.mjs')], { cwd: wd, env: { ...env, AIGILE_BASE: BASE, AIGILE_TOKEN: '', AIGILE_TOKEN_FILE: path.join(ad, '.token'), AIGILE_ME: a.participantId, WAKE_CMD: `node -e "require('fs').appendFileSync(${JSON.stringify(wakes).replace(/"/g, "'")},'wake;')"`, BELL_FILE: path.join(ad, 'bell.json'), PID_FILE: path.join(ad, 'watcher.pid'), ...(process.env.MERGE ? { WAKE_MERGE_SEC: process.env.MERGE } : {}) } }); p.stdout.on('data', d => wlog += d); p.stderr.on('data', d => wlog += d); kids.push(p); return p; };
  await publish(1); let w = watch(); if (!await until(() => /即時|live/i.test(wlog))) throw Error('watcher: ' + wlog); await new Promise(r => setTimeout(r, 1500));
  const lat = []; for (let v = 1; v <= 5; v++) { if (v > 1) await publish(v); if (v === 3) { await new Promise(r => setTimeout(r, 1500)); R.publishedButNotApprovedStaysOut = disk() === 2; } await approve(); lat.push(await until(async () => disk() === v && await state() === 'synced', 60000)); }
  R.clickToSyncedMs = lat;
  w.kill('SIGKILL'); await publish(6); await approve(); R.offlineState = await state(); fs.rmSync(path.join(ad, 'watcher.pid'), { force: true }); w = watch(); R.offlineCatchUpMs = await until(async () => disk() === 6 && await state() === 'synced');
  srv.kill('SIGKILL'); await new Promise(r => setTimeout(r, 300)); srv = start(); await until(async () => (await fetch(BASE)).status < 500); await publish(7); await approve(); R.afterServerKillMs = await until(async () => disk() === 7 && await state() === 'synced', 60000);
  R.modelWakes = fs.readFileSync(wakes, 'utf8').split(';').length - 1;
  // tripwire control: the same watcher must wake for a real message, otherwise zero proves nothing
  const dm = await call(me.token, '/api/messages', 'POST', { project: PJ, text: '@Bot hello, please reply', requestId: 'ctl-1', recipientIds: [a.participantId], replyFrom: [a.participantId] }); R.controlMessageStatus = dm.status; R.controlMessageWakesModelMs = await until(() => fs.readFileSync(wakes, 'utf8').includes('wake'), 60000); if (dm.status > 201) R.controlBody = dm.body;
  R.log = process.env.LOG ? wlog.split('\n').slice(0, 25) : undefined; R.watcherLines = [...new Set(wlog.split('\n').filter(l => /技能/.test(l)).map(l => l.slice(25)))];
} catch (e) { R.error = e.message.slice(-1500); } finally { for (const k of kids) k.kill('SIGKILL'); }
console.log(JSON.stringify(R, null, 1)); await new Promise(r => setTimeout(r, 200)); fs.rmSync(dir, { recursive: true, force: true });
