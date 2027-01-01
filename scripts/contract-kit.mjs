// 搬後端模組時用的契約測試共用：開一個 app、建幾個人，並記下每一次的請求和回應。
// 設 CONTRACT_LOG=檔名 會把整份紀錄寫出來（代號和時間換成固定的字），新舊程式各跑一次就能逐字比對。
import './test-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.js';
import { dbStorage } from '../src/storage-db.ts';
import { memStorage } from '../src/storage-memory.ts';
import { adminSession } from './test-admin.js';
import { appCaller } from './test-call.js';
import { openTestDb } from './test-db.js';
import { testToken } from './test-token.js';

export async function contractKit(name, config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `aigile-${name}-`));
  const db = await openTestDb(path.join(dir, 'switch.db'));
  const docs = memStorage(); // 專案文件的本體
  const pushed = [], log = [];
  const online = []; // 正開著網頁的人；要測即時通知給誰就把 id 放進來
  const live = { toPeople: (ids, type, data, workspace) => pushed.push({ ids: [...ids], type, data, ...(workspace ? { workspace } : {}) }), connectedIds: () => online, dropPerson() {}, size: () => 0 };
  const app = createApp({ db, live, storage: dbStorage(db), docStorage: docs, docText: '', config: { openJoin: '1', rateLimitPerMin: '100000', teamCacheMs: '0', ...config } });
  const send = appCaller(app);
  // person.headers：這個人每次請求多帶的標頭
  const sendAs = person => (person?.headers ? appCaller((req, base) => { for (const [key, value] of Object.entries(person.headers)) req.headers.set(key, value); return app(req, base); }) : send);

  // 隨機代號、時間 → 固定的字；同一個代號每次都換成同一個字
  const known = new Map();
  const plain = value => JSON.parse(JSON.stringify(value ?? null, (key, inner) => (['token', 'shortCode'].includes(key) ? '<random>' : inner)).replace(/\b[a-z]{1,8}_[A-Za-z0-9_-]{8,}|\d{4}-\d\d-\d\dT[\d:.]+Z|\b1[6-9]\d{11}\b|\bPG_[A-Z0-9]{4}\b/g, found => {
    if (found.startsWith('PG_')) return 'PG_<code>';
    if (/^\d/.test(found)) return found.includes('T') ? '<time>' : '0';
    if (!known.has(found)) known.set(found, `<${found.split('_')[0]}-${known.size + 1}>`);
    return known.get(found);
  }));
  const call = async (person, url, method = 'GET', body) => {
    const file = body instanceof Uint8Array; // 上傳的檔案原樣送出，紀錄只寫大小
    const { status, body: result, text } = await sendAs(person)(person?.token, encodeURI(url), method, body, file);
    log.push(plain({ person: person?.name, method, url, body: file ? `${body.length} bytes` : body, status, result: result ?? text }));
    return { status, body: result ?? text };
  };
  /** 成功就回內容 */
  const ok = async (...args) => {
    const { status, body } = await call(...args);
    assert.ok(status < 300, `${args[2] ?? 'GET'} ${args[1]}：${status} ${JSON.stringify(body)}`);
    return body;
  };
  /** 失敗要是這個狀態和代碼 */
  const fails = async (status, code, ...args) => {
    const { status: got, body } = await call(...args);
    assert.deepEqual([got, body?.error?.code], [status, code], `${args[2] ?? 'GET'} ${args[1]} ${JSON.stringify(args[3] ?? '')}：${JSON.stringify(body)}`);
  };
  /** 第一個人是管理員 */
  async function person(personName, projects) {
    const joined = await ok(null, '/api/join', 'POST', { name: personName, role: '' });
    const someone = { id: joined.participant.participantId, name: personName, token: joined.token };
    if (projects) await db.run('UPDATE participants SET projects = ? WHERE id = ?', projects.join(','), someone.id);
    return someone;
  }
  async function signIn(someone) { someone.token = (await adminSession(send, someone.token, { username: `user${known.size}${log.length}` })).token; return someone; }
  async function ai(owner, aiName, projects) {
    const made = await ok(owner, '/api/my-ais', 'POST', { projects, roleKey: 'PG', role: 'PG', name: aiName, duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' });
    return { id: made.participantId, name: aiName, token: await testToken(db, made.participantId) };
  }
  /** 從上次之後推給畫面的即時通知 */
  const takePushed = type => pushed.splice(0).filter(item => !type || item.type === type);
  async function close() {
    if (process.env.CONTRACT_LOG) fs.writeFileSync(process.env.CONTRACT_LOG, log.map(entry => JSON.stringify(entry)).join('\n') + '\n');
    // run-all 會清掉整輪的 schema；單獨執行時自己清，不然測試資料庫會一直變大
    const { name } = await db.get('SELECT quote_ident(current_schema()) AS name');
    await db.run(`DROP SCHEMA ${name} CASCADE`);
    await db.close?.();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  /** 上次之後每一次呼叫的結果：成功是 ok，失敗是錯誤代碼，連續一樣的寫成「代碼×次數」。舊程式刪掉之後，靠這個擋住權限改壞 */
  let checked = 0;
  function outcomes(expected) {
    const codes = log.slice(checked).filter(entry => entry.url).map(({ status, result }) => (status < 300 ? 'ok' : result?.error?.code ?? String(status)));
    checked = log.length;
    const runs = [];
    for (const code of codes) { if (runs.at(-1)?.code === code) runs.at(-1).n++; else runs.push({ code, n: 1 }); }
    assert.equal(runs.map(({ code, n }) => (n > 1 ? `${code}×${n}` : code)).join(' '), expected);
  }
  /** 把資料庫裡留下的東西也記進紀錄，一起比對 */
  const note = (what, value) => log.push(plain({ note: what, value }));
  return { app, db, docs, call, ok, fails, note, outcomes, person, signIn, ai, pushed: takePushed, online, runScheduled: () => app.runScheduled({ force: true }), close };
}
