// How much the RETURNING gap in the restore lock matters, through the real application.
import assert from 'node:assert/strict'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { createApp } from '../../../src/core.js'; import { dbStorage } from '../../../src/storage-db.js'; import { openNodeDb } from '../../../src/db-node.js';
import { appCaller } from '../../../scripts/test-call.js'; import { adminSession } from '../../../scripts/test-admin.js'; import { APP_VERSION } from '../../../src/version.js';
const raw = openNodeDb(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lock-')), 'a.db'), { legacyProjects: true });
let hold = null, reached; const arrived = () => new Promise(r => { reached = r; });
const db = { ...raw, async get(sql, ...a) { if (hold && hold.re.test(sql)) { const h = hold; hold = null; reached(); await h.gate; } return raw.get(sql, ...a); } };
const app = createApp({ db, storage: dbStorage(db), docText: '', config: { openJoin: '1', rateLimitPerMin: '100000' } }), call = appCaller(app);
const owner = (await call(null, '/api/join', 'POST', { name: 'Admin' })).body, admin = await adminSession(call, owner.token);
const begin = () => call(admin.token, '/api/admin/restore/begin', 'POST', { format: 'aigile-backup', formatVersion: 1, appVersion: APP_VERSION });
// (a) card note: the site has a card, so it is not empty
const project = (await call(admin.token, '/api/projects')).body.items[0].id;
const card = (await call(admin.token, '/api/cards', 'POST', { project, type: '工作', title: 'T', requestId: 'r1', status: '待處理' })).body;
let r = await begin(); console.log('restore with a card present:', r.status, r.body.error?.code);
await raw.run('DELETE FROM card_log'); await raw.run('DELETE FROM cards');
// (b) failed password login on an empty site: its counter uses RETURNING
let open; hold = { re: /RETURNING/, gate: new Promise(r => { open = r; }) }; const at = arrived();
const login = call(null, '/api/auth/password', 'POST', { username: 'nobody', password: 'wrong-pass-1' });
const got = await Promise.race([at.then(() => 'held at a RETURNING write'), login.then(x => 'finished ' + x.status)]); console.log('failed login:', got);
r = await begin(); console.log('restore on an empty site:', r.status, r.body.error?.code ?? 'started'); open(); const l = await login;
console.log('login answered', l.status, l.body.error?.code, '| rows written during the restore:', JSON.stringify(await raw.all('SELECT * FROM login_fails')));
