// 兩台伺服器共用一個資料庫：在一台改權限，另一台的下一個請求就要照新的，不能等快取過期。
// 每次改完都先確認另一台用的是舊的（快取是熱的），再看改完之後的第一個請求。用法：node scripts/two-servers-test.js
import assert from 'node:assert/strict';
import { createApp } from '../src/core.ts';
import { dbStorage } from '../src/storage-db.ts';
import { contractKit } from './contract-kit.mjs';
import { appCaller } from './test-call.js';

const kit = await contractKit('two-servers'), { db } = kit;
const server = (more = {}) => { const send = appCaller(createApp({ db: { ...db, ...more }, storage: dbStorage(db), docStorage: kit.docs, docText: '', config: { openJoin: '1', rateLimitPerMin: '10000000' } })); return (who, url, method, body) => send(who?.token, encodeURI(url), method, body); };
/** 設了 held，另一台讀到唯讀名單之後先卡住，等 held.release() */
let held = null;
const slow = { query: async (sql, args) => { const rows = await db.query(sql, args); if (held && !held.isHit && args?.includes('read_only')) { held.isHit = true; held.reached(); await held.released; } return rows; } };
const hold = () => { held = { isHit: false }; held.hit = new Promise(done => { held.reached = done; }); held.released = new Promise(done => { held.release = done; }); return held; };
const A = server(), B = server(slow), said = ({ status, body }) => (status < 300 ? 'ok' : `${status} ${body.error.code}`);
const ok = async (...args) => { const reply = await A(...args); assert.ok(reply.status < 300, `${args[2] ?? 'GET'} ${args[1]}：${JSON.stringify(reply.body)}`); return reply.body; };
try {
  const boss = await kit.signIn(await kit.person('Boss')), [M, N] = [(await ok(boss, '/api/projects', 'POST', { name: 'Main' })).id, (await ok(boss, '/api/projects', 'POST', { name: 'Next' })).id];
  const amy = await kit.person('Amy', [M, N]), ben = await kit.person('Ben', [M, N]), bot = await kit.ai(ben, 'Bot', [M]); await db.run("UPDATE app_settings SET value = value || 'x' WHERE key = 'people_ver'");
  const matrix = change => ok(boss, '/api/members/matrix', 'PUT', { changes: [change] }); let n = 0;
  const post = (who, project = M) => B(who, '/api/messages', 'POST', { requestId: `m${++n}`, project, text: 'x' }), lead = () => B(amy, `/api/projects/${M}`, 'PATCH', { description: `d${++n}` }), sees = async (who, project) => (await B(who, '/api/projects')).body.items.some(({ id, archived }) => id === project && !archived);
  /** look：另一台看到的；before、after：改之前、改之後 */
  const at = async (what, look, before, change, after) => { for (let i = 0; i < 2; i++) assert.equal(await look(), before, `${what}：改之前`); await change(); assert.equal(await look(), after, `${what}：改完的第一個請求`); };
  const write = (who, project) => async () => said(await post(who, project));

  await at('設成唯讀', write(amy), 'ok', () => matrix({ id: amy.id, readOnlyIn: [M] }), '403 READ_ONLY');
  await at('取消唯讀', write(amy), '403 READ_ONLY', () => matrix({ id: amy.id, readOnlyIn: [] }), 'ok');
  await at('主人唯讀，他的 AI 也是', write(bot), 'ok', () => matrix({ id: ben.id, readOnlyIn: [M] }), '403 READ_ONLY'); await matrix({ id: ben.id, readOnlyIn: [] });
  await at('變成負責人', async () => said(await lead()), '403 NOT_ADMIN', () => matrix({ id: amy.id, leaderOf: [M] }), 'ok');
  await at('不再是負責人', async () => said(await lead()), 'ok', () => matrix({ id: amy.id, leaderOf: [] }), '403 NOT_ADMIN');
  const title = async () => (await B(boss, '/api/roster')).body.members.find(({ participantId }) => participantId === amy.id).memberships.find(({ project }) => project === M)?.title;
  await at('專案角色', title, '', () => matrix({ id: amy.id, projectRoles: { [M]: 'QA' } }), 'QA');
  await at('移出專案', write(amy, N), 'ok', () => ok(boss, `/api/participants/${amy.id}/projects`, 'PUT', { projects: [M] }), '403 PROJECT_FORBIDDEN');
  await at('改成私人專案', () => sees(ben, N), true, async () => { await ok(boss, `/api/participants/${ben.id}/projects`, 'PUT', { projects: [M] }); await ok(boss, `/api/projects/${N}/visibility`, 'PUT', { visibility: 'private' }); }, false);
  const third = (await ok(boss, '/api/projects', 'POST', { name: 'Third' })).id; await at('封存專案', () => sees(boss, third), true, () => ok(boss, `/api/projects/${third}/archive`, 'POST'), false);
  await at('停用帳號', async () => said(await B(ben, '/api/me')), 'ok', () => ok(boss, `/api/participants/${ben.id}/disable`, 'POST', {}), '401 INVALID_TOKEN'); assert.match(said(await B(bot, '/api/me')), /^401/, '他的 AI 也是');

  // 讀到舊名單的請求比較晚才做完：不能把舊的存回去
  await matrix({ id: amy.id, readOnlyIn: [M] }); const reads = () => B(amy, '/api/projects'); await matrix({ id: amy.id, readOnlyIn: [] }); const late = hold(), old = reads(); await Promise.race([late.hit, old]); assert.ok(late.isHit, '沒有讀唯讀名單');
  await matrix({ id: amy.id, readOnlyIn: [M] }); assert.equal(said(await post(amy)), '403 READ_ONLY'); late.release(); await old; assert.equal(said(await post(amy)), '403 READ_ONLY', '舊的讀取做完之後'); held = null; await matrix({ id: amy.id, readOnlyIn: [] });

  // 一直有人在讀的時候反覆改：每次改完的第一個請求都要對，不會被比較早開始的讀取蓋回舊的
  let isOver = false; const readers = Array.from({ length: 6 }, async () => { while (!isOver) await B(boss, `/api/messages?project=${M}`); });
  for (let i = 0; i < 60; i++) { const isOn = i % 2 === 0; await matrix({ id: amy.id, readOnlyIn: isOn ? [M] : [] }); for (let k = 0; k < 3; k++) assert.equal(said(await post(amy)), isOn ? '403 READ_ONLY' : 'ok', `第 ${i} 次的第 ${k} 個請求`); } isOver = true; await Promise.all(readers);
  console.log('two-servers-test：全部通過');
} finally { await kit.close(); }
