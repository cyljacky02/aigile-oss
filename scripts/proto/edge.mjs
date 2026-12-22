// Edge probes for the reconciler alone, runnable on Windows: upgrade of an existing site, open file handles, a reader during swaps.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import http from 'node:http'; import { createHash } from 'node:crypto'; import { spawn } from 'node:child_process';
import { reconcileSkills } from '../../public/aigile-skill-reconcile.mjs';
const sha = s => createHash('sha256').update(s).digest('hex'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-')), R = { platform: process.platform };
let files = [], gen = 0; const canon = f => JSON.stringify(f.map(x => [x.path, x.text]).sort((a, b) => (a[0] < b[0] ? -1 : 1)));
const set = v => { gen++; files = [{ path: 'SKILL.md', text: 'v' + v }, ...Array.from({ length: 8 }, (_, i) => ({ path: `ref/${i}.md`, text: `v${v}` }))]; };
const want = () => ({ generation: gen, etag: `${gen}.0123456789abcdef`, items: gen ? [{ skillId: 's', name: 'demo', project: 'p', version: gen, sha256: sha(canon(files)), own: false, kind: 'skill' }] : [] });
const srv = http.createServer((q, s) => { q.resume(); s.setHeader('content-type', 'application/json'); s.end(JSON.stringify(q.url.endsWith('/desired') ? want() : q.url.endsWith('/s') ? { files } : { ok: true })); });
await new Promise(r => srv.listen(0, '127.0.0.1', r)); const base = `http://127.0.0.1:${srv.address().port}`, ad = path.join(dir, 'w/.aigile/PG_X'), demo = path.join(dir, 'w/.claude/skills/demo');
const go = async () => { try { return await reconcileSkills({ agentDir: ad, base, token: 't', etag: want().etag, tool: 'claude' }); } catch (e) { return e.code || e.message; } };
const cur = () => { try { return fs.readFileSync(path.join(demo, 'SKILL.md'), 'utf8'); } catch { return null; } };
fs.mkdirSync(ad, { recursive: true }); fs.mkdirSync(demo, { recursive: true }); fs.writeFileSync(path.join(demo, 'SKILL.md'), 'old'); fs.writeFileSync(path.join(demo, '.aigile-skill.json'), JSON.stringify({ agent: 'PG_X', sha256: 'x' }));
await go(); R.existingSkillSurvivesUpgradeWithNoApprovals = cur() === 'old';
set(1); R.install = [await go(), cur()];
// another process (an AI, antivirus, an editor) holds a file open while an update arrives
const hold = spawn(process.execPath, ['-e', `require('fs').openSync(${JSON.stringify(path.join(demo, 'SKILL.md'))},'r');console.log('x');setInterval(()=>{},1e3)`]); await new Promise(r => hold.stdout.once('data', r));
set(2); R.updateWhileFileOpen = [await go(), cur()]; hold.kill(); await new Promise(r => hold.once('exit', r)); R.nextPassAfterRelease = [await go(), cur()];
// a separate process reads continuously during 100 swaps
const rd = spawn(process.execPath, ['-e', `const fs=require('fs'),d=${JSON.stringify(demo)};let n=0,miss=0,mixed=0;process.on('message',()=>{process.send({n,miss,mixed});process.exit()});(function f(){for(let i=0;i<20;i++){n++;try{const a=fs.readFileSync(d+'/SKILL.md','utf8'),b=fs.readFileSync(d+'/ref/7.md','utf8');if(a!==b)mixed++}catch{miss++}}setImmediate(f)})();process.send('up')`], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
await new Promise(r => rd.once('message', r)); let failed = 0; for (let v = 3; v < 103; v++) { set(v); if (await go() !== true) failed++; } for (let i = 0; i < 5 && cur() !== 'v102'; i++) await go();
const got = new Promise(r => rd.once('message', r)); rd.send('stop'); R.reader = { ...(await got), swaps: 100, swapsNeedingRetry: failed, final: cur() };
console.log(JSON.stringify(R, null, 1)); srv.close(); srv.closeAllConnections(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
