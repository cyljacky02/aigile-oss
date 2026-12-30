// LAB. LAB_MODE: queue | none | tx | txlock | txrw | ssi
import * as queue from './write-turns-queue.js';
import { txStore, stats } from './db-pg.js';
const MODE = process.env.LAB_MODE || 'queue';
const TX = MODE.startsWith('tx') || MODE === 'ssi';
const wait = ms => new Promise(r => setTimeout(r, ms));
class Again extends Error {}
// routes that only append rows
const APPEND = /^POST \/api\/(messages|dm|notifications\/ack|files)$/;
async function begin(t) {
  t.client = await t.pool.connect(); t.drop = () => {}; t.client.on('error', t.drop);
  await t.client.query(MODE === 'ssi' ? 'BEGIN ISOLATION LEVEL SERIALIZABLE' : 'BEGIN');
  if (MODE === 'txlock') await t.client.query('SELECT pg_advisory_xact_lock(99, hashtext(current_schema()))');
  if (MODE === 'txrw') await t.client.query(`SELECT pg_advisory_xact_lock${APPEND.test(t.label) ? '_shared' : ''}(99, hashtext(current_schema()))`);
  t.open = true; t.chain = Promise.resolve();
}
async function end(t, ok) {
  await t.chain; t.open = false;
  try {
    if (globalThis.LAB_DEAD) { await t.client.query('ROLLBACK'); throw new Error('server stopped'); }
    if (!ok || t.conflict || t.poisoned) { await t.client.query('ROLLBACK'); if (t.conflict) throw t.conflict; if (ok && t.poisoned) throw t.poisoned; }
    else { await t.client.query('COMMIT'); stats.commit++; }
  } finally { t.client.off('error', t.drop); t.client.release(); }
}
const conflict = e => ['40001', '40P01'].includes(e?.code);
export function createWriteTurns({ db } = {}) {
  if (MODE === 'queue') { const q = queue.createWriteTurns(); return { ...q, after: f => f(), retrying: f => f() }; }
  if (!TX) return { run: (_, w) => w(), apart: (_, w) => Promise.resolve().then(w), busy: () => false, after: f => f(), retrying: f => f() };
  async function run(label, work) {
    if (txStore.getStore()?.active) return work();
    const t = { pool: db.pool, label, active: true, after: [], split: false };
    let out, err;
    await begin(t);
    try { out = await txStore.run(t, work); } catch (e) { err = e; }
    const keep = !err || (err.status && err.status < 500); // 4xx keeps its writes (failed sign-in counters)
    try { await end(t, keep); } catch (e) { t.active = false; if (conflict(e)) { if (t.split) { stats.giveup++; throw e; } stats.retry++; throw Object.assign(new Again('retry'), { code: 'AGAIN' }); } throw e; }
    t.active = false;
    if (keep) for (const f of t.after) f();
    if (err) throw err;
    return out;
  }
  const loop = async fn => { for (let n = 0; ; n++) { try { return await fn(); } catch (e) { if (e.code !== 'AGAIN') throw e; if (n > 40) { stats.giveup++; throw new Error('gave up'); } await wait(Math.random() * Math.min(50, 2 ** n)); } } };
  return { run: (l, w) => txStore.getStore()?.active ? w() : run(l, w), transactional: MODE === 'ssi',
    apart: (label, work) => { const t = txStore.getStore(); const go = () => txStore.exit(() => loop(() => run(label, work)));
      return t?.active ? new Promise((ok, no) => t.after.push(() => go().then(ok, no))) : go(); },
    busy: () => false, after: f => { const t = txStore.getStore(); t?.active ? t.after.push(f) : f(); }, retrying: loop };
}
export async function whileWaiting(work) {
  if (MODE === 'queue') return queue.whileWaiting(work);
  const t = txStore.getStore();
  if (!TX || !t?.open) return work();
  await end(t, true); t.split = true; // commit, wait outside, start again
  try { return await txStore.exit(work); } finally { await begin(t); }
}
