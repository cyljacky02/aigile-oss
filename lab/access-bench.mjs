// node bench.mjs <repo> <單程延遲毫秒>：真的 app，20 個人同時發訊息、建卡；中間放一個會延遲的 TCP 轉送
import net from 'node:net';
const [repo, delay] = [process.argv[2], Number(process.argv[3])];
const target = new URL(process.env.AIGILE_TEST_PG_URL);
let trips = 0;
const proxy = net.createServer(c => { const s = net.connect(Number(target.port), target.hostname); c.setNoDelay(); s.setNoDelay();
  const pipe = (a, b, count) => { a.on('data', d => { if (count) trips++; delay ? setTimeout(() => b.destroyed || b.write(d), delay) : b.write(d); }); a.on('close', () => setTimeout(() => b.destroy(), delay + 5)); a.on('error', () => {}); };
  pipe(c, s, true); pipe(s, c, false); });
await new Promise(r => proxy.listen(0, '127.0.0.1', r));
const { openPgDb } = await import(repo + '/src/node/db-pg.ts'); const { createApp } = await import(repo + '/src/core.ts'); const { dbStorage } = await import(repo + '/src/storage-db.ts');
const schema = 't_bench' + process.pid; const u = new URL(target); u.port = proxy.address().port;
const db = await openPgDb(u.href, { schema }); 
const app = createApp({ db, storage: dbStorage(db), docText: '', config: { openJoin: '1', rateLimitPerMin: '1000000' } });
const call = async (token, url, method = 'GET', body) => { const r = await app(new Request('http://x' + url, { method, headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }), 'http://x'); const j = await r.json(); if (r.status >= 300) throw new Error(url + JSON.stringify(j)); return j; };
const people = []; for (let i = 0; i < 20; i++) people.push((await call(null, '/api/join', 'POST', { name: 'P' + i, role: '' })));
const P = '預設專案'; await db.run('UPDATE participants SET projects = ?', P); for (const p of people) await call(p.token, '/api/me');
let n = 0;
async function measure(name, one) { const t0 = performance.now(), end = t0 + 6000, lat = []; trips = 0; const before = n;
  await Promise.all(people.map(async p => { while (performance.now() < end) { const s = performance.now(); await one(p); lat.push(performance.now() - s); } }));
  lat.sort((a, b) => a - b); const sec = (performance.now() - t0) / 1000; console.log(name.padEnd(10), `${(lat.length / sec).toFixed(0)}/s  p50 ${lat[lat.length >> 1].toFixed(0)}ms p95 ${lat[Math.floor(lat.length * .95)].toFixed(0)}ms  來回 ${(trips / lat.length).toFixed(1)} 次/個`); }
await measure('message', p => call(p.token, '/api/messages', 'POST', { requestId: 'r' + ++n, project: P, text: '訊息 ' + n }));
await measure('card', p => call(p.token, '/api/cards', 'POST', { requestId: 'c' + ++n, project: P, title: 'T' + n, reason: 'r', next: 'n', ownerId: p.participant.participantId }));
await measure('read', p => call(p.token, `/api/messages?project=${encodeURIComponent(P)}&limit=30`));
await db.run(`DROP SCHEMA ${schema} CASCADE`); process.exit(0);
