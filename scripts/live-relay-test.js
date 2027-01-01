// 即時通知轉給連在別台伺服器的人：誰收得到照原本的權限、收回登入會斷線、連線斷掉會自己接回來、只有一台時什麼都不送。
// 每台都是完整的應用程式，用真的 PostgreSQL 通知。用法：node scripts/live-relay-test.js
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { createApp } from '../src/core.ts';
import { createLiveHub } from '../src/messages/live.ts';
import { connectPg } from '../src/node/db-pg.ts';
import { liveRelay } from '../src/node/live-relay.ts';
import { dbStorage } from '../src/storage-db.ts';
import { contractKit } from './contract-kit.mjs';
import { appCaller } from './test-call.js';

const kit = await contractKit('live-relay'), { db } = kit, { name: schema } = await db.get('SELECT current_schema() AS name'), opened = [];
/** 一台伺服器。sent：它送出去的通知 */
async function server(at = schema, beatMs) {
  const sent = [], clients = [], door = { open: null }, connect = async () => { await door.open; const client = await connectPg(process.env.AIGILE_TEST_PG_URL), { query } = client; client.query = (text, values) => { if (String(text).includes('pg_notify')) sent.push(...values[1].map(one => JSON.parse(one))); return query.call(client, text, values); }; clients.push(client); return client; };
  const relay = liveRelay({ connect, schema: at, beatMs }), hub = createLiveHub({ maxPerMember: 1000, maxConnections: 5000, onChange: relay.changed }), live = await relay.join(hub); opened.push(relay);
  const app = createApp({ db: { ...db }, live, storage: dbStorage(db), docStorage: kit.docs, docText: '', config: { openJoin: '1', rateLimitPerMin: '1000000', teamCacheMs: '0' } }), send = appCaller(app);
  const call = async (who, url, method, body) => { const reply = await send(who?.token, encodeURI(url), method, body); assert.ok(reply.status < 300, `${url}：${JSON.stringify(reply.body)}`); return reply.body; };
  /** 開網頁：events 是收到的，閉上時 isOver */
  const open = async who => { const response = await app(new Request('http://x/api/live', { headers: { authorization: `Bearer ${who.token}`, ...who.headers } }), 'http://x'); assert.equal(response.status, 200); const page = { events: [], isOver: false }, reader = response.body.getReader(), decoder = new TextDecoder(); void (async () => { for (;;) { const { done, value } = await reader.read().catch(() => ({ done: true })); if (done) { page.isOver = true; return; } for (const [, type, data] of decoder.decode(value).matchAll(/event: (\S+)\ndata: (.*)/g)) if (type !== 'hello') page.events.push([type, JSON.parse(data)]); } })(); page.close = () => reader.cancel(); return page; };
  return { relay, hub, live, sent, clients, door, call, open };
}
const until = async (what, check) => { for (const end = Date.now() + 5000; ;) { if (await check()) return; assert.ok(Date.now() < end, `等太久：${what}`); await wait(5); } };
const types = page => page.events.map(([type]) => type);

try {
  const boss = await kit.signIn(await kit.person('Boss')), A = (await kit.ok(boss, '/api/projects', 'POST', { name: 'Main' })).id, B = (await kit.ok(boss, '/api/projects', 'POST', { name: 'Side' })).id, amy = await kit.person('Amy', [A]), ben = await kit.person('Ben', [B]), bot = await kit.ai(amy, 'Bot', [A]); await db.run("UPDATE app_settings SET value = value || 'x' WHERE key = 'people_ver'");
  let n = 0; const post = (on, who, body = {}) => on.call(who, '/api/messages', 'POST', { project: A, text: 'hi', requestId: `r${++n}`, ...body });

  // ---------- 只有一台：什麼都不送 ----------
  const one = await server(), home = await one.open(amy); await wait(50); const quiet = one.sent.length; await post(one, boss); await until('自己這台', () => types(home).includes('message')); await wait(50); assert.equal(one.sent.length, quiet, '沒有別台就不送'); home.close();

  // ---------- 兩台 ----------
  const two = await server(), amyPage = await two.open(amy), benPage = await two.open(ben), botPage = await two.open(bot); await until('知道誰連著另一台', () => one.live.connectedIds('default').length === 3); assert.deepEqual(one.live.connectedIds('other'), []);
  const { messageId } = await post(one, boss, { recipientIds: [amy.id], replyFrom: [amy.id] }); await until('另一台收到', () => types(amyPage).includes('notify')); assert.deepEqual(amyPage.events.filter(([type]) => ['message', 'notify'].includes(type)), [['message', { id: messageId, project: A }], ['notify', { messageId }]]); await wait(30); assert.ok(!types(benPage).includes('message'), '不在這個專案的人收不到'); assert.ok(one.sent.every(each => !JSON.stringify(each).includes('"hi"')), '不含內容');
  botPage.events.length = 0; await post(one, boss, { text: `@Bot hi`, recipientIds: [bot.id], replyFrom: [bot.id] }); await until('門鈴', () => types(botPage).includes('doorbell'));
  benPage.events.length = 0; await one.call(boss, `/api/participants/${ben.id}/projects`, 'PUT', { projects: [A, B] }); await post(one, boss); await until('剛加入專案的人也收得到', () => types(benPage).includes('message'));
  benPage.events.length = 0; await one.call(boss, `/api/participants/${ben.id}/projects`, 'PUT', { projects: [B] }); await until('專案清單更新', () => types(benPage).includes('projects')); await post(one, boss); await wait(60); assert.ok(!types(benPage).includes('message'), '移出之後馬上收不到');
  // 收回登入：連在別台的也要斷
  await one.call(boss, `/api/participants/${ben.id}/disable`, 'POST', {}); await until('停用後斷線', () => benPage.isOver); await until('也知道他離開了', () => !one.live.connectedIds().includes(ben.id));
  amyPage.close(); await until('關掉網頁', () => !one.live.connectedIds().includes(amy.id));

  // ---------- 很多人：一則通知放不下，分批送 ----------
  const crowd = Array.from({ length: 900 }, (_, i) => ({ id: `p_${String(i).padStart(18, 'x')}`, kind: 'human' })), got = new Set(); for (const person of crowd) { const { response } = two.hub.open(person), reader = response.body.getReader(); void (async () => { for (;;) { const { done, value } = await reader.read(); if (done) return; if (new TextDecoder().decode(value).includes('event: big')) got.add(person.id); } })(); }
  await until('全部都知道', () => one.live.connectedIds('default').length >= 900); one.live.toPeople(crowd.map(({ id }) => id), 'big', { x: 1 }); await until('全部都收到', () => got.size === 900); const third = await server(); await until('新來的一台也問得到', () => third.live.connectedIds('default').length >= 900);

  // ---------- 連線斷掉：自己接回來，期間不影響自己這台 ----------
  const { error } = console; console.error = () => {}; const page = await two.open(amy); await until('連上', () => one.live.connectedIds().includes(amy.id)); const { pid } = (await two.clients.at(-1).query('SELECT pg_backend_pid() AS pid')).rows[0]; await db.get('SELECT pg_terminate_backend(?::int) AS x', pid); two.hub.dropPerson(crowd[0].id); await until('重新連線', () => two.clients.length > 1); await until('斷線期間離開的也知道', () => !one.live.connectedIds().includes(crowd[0].id)); const late = await two.open(bot); await until('斷線期間連上的也補報', () => one.live.connectedIds().includes(bot.id)); page.events.length = 0; await post(one, boss); await until('接回來之後', () => types(page).includes('message')); page.events.length = 0; await post(two, boss); await until('自己這台', () => types(page).includes('message')); late.close();
  // 聽的那一台斷線：期間別台有人離開，接回來要知道
  const { pid: mine } = (await one.clients.at(-1).query('SELECT pg_backend_pid() AS pid')).rows[0], before = one.clients.length; let letIn; one.door.open = new Promise(done => { letIn = done; }); await db.get('SELECT pg_terminate_backend(?::int) AS x', mine); two.hub.dropPerson(crowd[1].id); await wait(60); assert.ok(one.live.connectedIds().includes(crowd[1].id), '斷線時還不知道'); letIn(); await until('重新連線', () => one.clients.length > before); await until('沒聽到的離開也知道', () => !one.live.connectedIds().includes(crowd[1].id)); assert.ok(one.live.connectedIds().includes(crowd[2].id)); console.error = error;

  // ---------- 以為別台關了，其實還在 ----------
  const X = await server('pair_site', 30), Y = await server('pair_site', 1e6), guest = id => ({ id, kind: 'human' }); X.hub.open(guest('p_before')); await until('知道', () => Y.live.connectedIds().includes('p_before')); await wait(200); X.hub.open(guest('p_during')); await wait(60); assert.ok(!Y.live.connectedIds().includes('p_during'), '它以為沒有別台，所以沒說'); Y.hub.open(guest('p_other')); await until('一聽到就補說', () => Y.live.connectedIds().includes('p_during')); await until('也知道對方的', () => X.live.connectedIds().includes('p_other'));

  // ---------- 同一個資料庫的別的站收不到 ----------
  const stranger = await server('another_site'); await wait(50); assert.deepEqual(stranger.live.connectedIds(), []);
  console.log('live-relay-test：全部通過');
} finally { for (const relay of opened) await relay.close(); await kit.close(); }
process.exit(0);
