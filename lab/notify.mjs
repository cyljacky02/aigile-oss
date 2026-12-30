// two real live hubs joined by batched NOTIFY sent after commit; 20 writers, 2 servers, every event must reach the person connected to the OTHER server
import pg from 'pg'; import { createLiveHub } from '../src/live.js';
const url = process.env.AIGILE_TEST_PG_URL, wait = ms => new Promise(r => setTimeout(r, ms));
const admin = new pg.Pool({ connectionString: url, max: 25 }); await admin.query('DROP TABLE IF EXISTS lab_ev; CREATE TABLE lab_ev (id bigint generated always as identity primary key, t text)');
async function server(name) {
  const hub = createLiveHub(), listen = new pg.Client({ connectionString: url }); await listen.connect(); await listen.query('LISTEN lab_live');
  listen.on('notification', m => { for (const [ids, type, data] of JSON.parse(m.payload)) hub.toPeople(ids, type, data); });
  let buf = [], timer = null;
  const flush = async () => { timer = null; const all = buf; buf = []; for (let i = 0; i < all.length; i += 50) await admin.query('SELECT pg_notify($1, $2)', ['lab_live', JSON.stringify(all.slice(i, i + 50))]); };
  return { hub, name, listen, publish: (...e) => { buf.push(e); timer ??= setTimeout(flush, 10); } };
}
const A = await server('A'), B = await server('B'), got = new Map();
const { response } = B.hub.open({ id: 'u1', kind: 'human' }); const rd = response.body.getReader(), dec = new TextDecoder();
(async () => { let s = ''; for (;;) { const { done, value } = await rd.read(); if (done) break; s += dec.decode(value); let i; while ((i = s.indexOf('\n\n')) >= 0) { const d = /data: (.*)/.exec(s.slice(0, i))?.[1]; s = s.slice(i + 2); if (d) { const j = JSON.parse(d); if (j.id) got.set(j.id, performance.now()); } } } })();
async function load(how) { const sent = new Map(), stop = performance.now() + 4000; let n = 0; got.clear();
  await Promise.all(Array.from({ length: 20 }, async (_, w) => { for (let k = 0; performance.now() < stop; k++) { const id = `${how}-${w}-${k}`; const c = await admin.connect();
    await c.query('BEGIN'); await c.query('INSERT INTO lab_ev (t) VALUES ($1)', [id]); if (how === 'in-transaction') await c.query('SELECT pg_notify($1,$2)', ['lab_live', JSON.stringify([[['u1'], 'message', { id }]])]); await c.query('COMMIT'); c.release();
    sent.set(id, performance.now()); if (how === 'after-commit batch') A.publish(['u1'], 'message', { id }); n++; } }));
  await wait(400); const lat = [...sent].filter(([i]) => got.has(i)).map(([i, t]) => got.get(i) - t).sort((a, b) => a - b);
  console.log(how.padEnd(20), `commits/s ${Math.round(n / 4)}`, how === 'none' ? '' : `delivered ${lat.length}/${n} p50 ${lat[lat.length >> 1]?.toFixed(1)}ms p99 ${lat[Math.floor(lat.length * .99)]?.toFixed(1)}ms`); }
for (let r = 0; r < 2; r++) for (const h of ['none', 'in-transaction', 'after-commit batch']) await load(h);
await admin.query('DROP TABLE lab_ev'); process.exit(0);
