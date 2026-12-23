// The real worker.js with one alternative swapped in: bundle size, then a run in local workerd on D1 and on PostgreSQL through
// a local Hyperdrive binding. This is emulation. Nothing is deployed and no Cloudflare account is used.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { HERE, ROOT, PG_URLS, SCHEMA, results, temp, writeResults } from '../lib/lab.mjs';
import { rewrite } from '../swap/rewrite.mjs';
import { freePort } from '../../../scripts/browser-kit.js';
import { openPgDb } from '../../../src/db-pg.js';
import pg from 'pg';

const alternatives = (process.env.EVAL_ALTERNATIVES || 'production,D,B,B2,C,A').split(','), targets = (process.env.EVAL_PLATFORMS || 'd1,pg16,pg17').split(',');
const wranglerBin = path.join(HERE, 'node_modules/wrangler/bin/wrangler.js'), env = { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false' };
const sh = (cmd, args, cwd) => { const r = spawnSync(cmd, args, { cwd, env, encoding: 'utf8' }); if (r.status) throw new Error(`${args.join(' ')}\n${r.stdout}\n${r.stderr}`); return r.stdout; };
sh(process.execPath, ['scripts/releases.mjs'], ROOT); // generated/ is git-ignored
const base = path.join(HERE, '.tmp/workers'); fs.rmSync(base, { recursive: true, force: true });

function project(alternative) {
  const dir = path.join(base, alternative); fs.mkdirSync(dir, { recursive: true });
  for (const f of ['worker.js', 'src', 'docs', 'generated', 'public']) fs.cpSync(path.join(ROOT, f), path.join(dir, f), { recursive: true });
  if (alternative !== 'production') {
    const chosen = path.join(HERE, 'swap', `chosen-${alternative}${alternative === 'A' ? '-worker' : ''}.mjs`), bridge = path.join(dir, 'bridge.mjs');
    fs.writeFileSync(bridge, fs.readFileSync(path.join(HERE, 'swap/bridge.mjs'), 'utf8').replace("'./chosen.mjs'", JSON.stringify(chosen)));
    for (const f of ['src/audit-log.ts', 'src/card-timing.ts', 'src/project-templates.ts', 'src/flow-deliveries.js', 'src/db-d1.js', 'src/db-pg-core.js']) fs.writeFileSync(path.join(dir, f), rewrite(f, fs.readFileSync(path.join(ROOT, f), 'utf8'), bridge));
  }
  let toml = fs.readFileSync(path.join(ROOT, 'wrangler.toml'), 'utf8').replace(/\[build\][\s\S]*?(?=\n\[assets\])/, '').replace('directory = "./dist"', `directory = ${JSON.stringify(path.join(ROOT, 'dist'))}`);
  fs.writeFileSync(path.join(dir, 'wrangler.toml'), toml);
  return dir;
}
function size(dir) {
  const out = path.join(dir, 'out'); sh(process.execPath, [wranglerBin, 'deploy', '--dry-run', '--outdir', out, '--minify'], dir);
  const minified = fs.readFileSync(path.join(out, 'worker.js')); fs.rmSync(out, { recursive: true });
  const text = sh(process.execPath, [wranglerBin, 'deploy', '--dry-run', '--outdir', out], dir);
  const [, total, gzip] = /Total Upload: ([\d.]+) KiB \/ gzip: ([\d.]+) KiB/.exec(text);
  return { uploadKiB: +total, gzipKiB: +gzip, minifiedGzipKiB: +(gzipSync(minified).length / 1024).toFixed(1) };
}
async function scenario(dir, target) {
  const state = temp('worker'), port = await freePort(), url = `http://127.0.0.1:${port}`; let cleanup = async () => {};
  const args = [wranglerBin, 'dev', '--local', '--port', String(port), '--ip', '127.0.0.1', '--persist-to', state, '--test-scheduled', '--var', 'ADMIN_PASSWORD:smoke-first-1'];
  if (target === 'd1') { const f = path.join(state, 'schema.sql'); fs.writeFileSync(f, SCHEMA); sh(process.execPath, [wranglerBin, 'd1', 'execute', 'DB', '--local', '--persist-to', state, '--file', f, '--yes'], dir); }
  else { // a database of its own: Hyperdrive connection strings cannot set search_path
    const name = `eval_worker_${process.pid}_${port}`, admin = new pg.Client({ connectionString: PG_URLS[target] }); await admin.connect(); await admin.query(`CREATE DATABASE ${name}`);
    const u = new URL(PG_URLS[target]); u.pathname = '/' + name; await (await openPgDb(u.href, { legacyProjects: false, max: 1 })).close();
    const config = path.join(dir, 'wrangler.hyperdrive.toml'); fs.writeFileSync(config, fs.readFileSync(path.join(dir, 'wrangler.toml'), 'utf8') + `\n[[hyperdrive]]\nbinding = "HYPERDRIVE"\nid = "local"\nlocalConnectionString = "${u.href}"\n`); args.push('--config', config);
    cleanup = async () => { await admin.query(`DROP DATABASE ${name} WITH (FORCE)`); await admin.end(); };
  }
  const server = spawn(process.execPath, args, { cwd: dir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] }); let log = ''; for (const s of [server.stdout, server.stderr]) s.on('data', d => { log += d; });
  try {
    for (let i = 0; !(await fetch(url + '/api/health').then(r => r.ok, () => false)); i++) { if (i > 120 || server.exitCode !== null) throw new Error('worker did not start: ' + log.slice(-600)); await new Promise(r => setTimeout(r, 500)); }
    const call = async (token, p, method = 'GET', body) => { const r = await fetch(url + p, { method, headers: { ...(token && { Authorization: `Bearer ${token}` }), 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
    const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body) + log.slice(-400)); return r.body; };
    const first = ok(await call(null, '/api/auth/password', 'POST', { username: 'admin', password: 'smoke-first-1' })).token;
    const token = ok(await call(first, '/api/me/password', 'PUT', { username: 'smoke', newPassword: 'smoke-second-1', newPasswordAgain: 'smoke-second-1', currentPassword: 'smoke-first-1' })).token || first, me = ok(await call(token, '/api/me')).participantId;
    const other = ok(await call(null, '/api/join', 'POST', { name: 'Member' }), 201); ok(await call(token, '/api/auth/reauth', 'POST', { password: 'smoke-second-1' }));
    ok(await call(token, `/api/participants/${other.participant.participantId}/workspace-role`, 'PUT', { role: 'admin' }));
    // 1 audit log
    assert.equal(ok(await call(token, `/api/audit-log?action=workspace.admin_role&actorId=${me}&limit=1`)).items[0].targetId, other.participant.participantId); assert.equal((await call(null, '/api/audit-log')).status, 401);
    // 2 card timing
    const project = ok(await call(token, '/api/projects')).items[0].id; ok(await call(token, '/api/cards', 'POST', { project, type: '工作', title: 'Worker card', requestId: 'w1', status: '待處理' }), 201);
    assert.equal(typeof ok(await call(token, `/api/projects/${encodeURIComponent(project)}/card-timing?days=7`)).current, 'object');
    // 3 templates: write, conflict, delete
    const statuses = [['待處理', 'gray'], ['進行中', 'blue'], ['已完成', 'green']].map(([category, color]) => ({ name: category, category, color }));
    const template = ok(await call(token, '/api/workspace/project-templates', 'POST', { name: 'Template', visibility: 'open', statuses }), 201), p = '/api/workspace/project-templates/' + template.id, saved = { name: template.name, visibility: template.visibility, statuses: template.statuses };
    ok(await call(token, p, 'PUT', { ...saved, name: 'Renamed', expected: saved })); assert.equal((await call(token, p, 'PUT', { ...saved, name: 'Late', expected: saved })).status, 409); assert.equal(ok(await call(token, '/api/workspace/project-templates')).items[0].name, 'Renamed'); ok(await call(token, p, 'DELETE', { expected: { ...saved, name: 'Renamed' } }));
    // 4 schedule: due deliveries are read, old ones expire
    assert.equal((await fetch(`${url}/__scheduled?cron=*%2F10+*+*+*+*`)).status, 200); await new Promise(r => setTimeout(r, 1500)); assert.doesNotMatch(log, /\[ERROR\]|Uncaught|500 (GET|POST|PUT)|failed:/, log.slice(-800));
  } finally { const done = new Promise(r => server.on('close', r)); try { process.kill(-server.pid, 'SIGTERM'); } catch {} await done; await cleanup(); fs.rmSync(state, { recursive: true, force: true }); }
}
const sizes = {};
for (const alternative of alternatives) {
  const dir = project(alternative); sizes[alternative] = size(dir); console.log(alternative, JSON.stringify(sizes[alternative]));
  for (const target of targets) { if (alternative === 'B2' && target === 'd1') continue; let status = 'PASS', note = 'local emulation'; try { await scenario(dir, target); } catch (e) { status = 'FAIL'; note = e.message.slice(0, 500); } results.push({ group: `${alternative} workerd`, name: target === 'd1' ? 'D1' : `Hyperdrive binding → ${target}`, status, note }); console.log(status, alternative, target, status === 'PASS' ? '' : note); }
}
fs.writeFileSync(path.join(HERE, 'results/bundle-size.json'), JSON.stringify(sizes, null, 1) + '\n');
writeResults('workers');
