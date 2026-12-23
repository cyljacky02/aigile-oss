// The same contract for every alternative on every platform.
// Reads are checked twice: against the production SQL (D) and against a plain JavaScript filter over the fixture.
// Writes run the same script on separate databases and the final tables must be identical.
import assert from 'node:assert/strict';
import { PLATFORMS, openPlatform, check, writeResults } from '../lib/lab.mjs';
import { deliveryStore } from '../../../src/flow-deliveries.js';
import { bindRestoreWrites } from '../../../src/restore-write-guard.js';
import { createQueries as control } from '../d-control/queries.ts';
import { forPlatform, nativeExec as nativeExecFor } from './alternatives.mjs';
import { wire } from '../c-drizzle-one-schema/wiring.ts';
import { openDrizzle } from '../a-drizzle/native.ts';
import { NAMES, PEOPLE, PROJECTS, fixtureRows, iso, load, random } from './fixtures.mjs';

const plain = rows => rows.map(r => ({ ...r }));
const byBytes = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const NOW = Date.parse('2026-12-23T00:00:00Z');
const frozen = async work => { const real = Date.now; Date.now = () => NOW; try { return await work(); } finally { Date.now = real; } };

function auditFilters(count) {
  const r = random(11), maybe = (p, f) => (r.next() < p ? f() : undefined);
  return Array.from({ length: count }, () => ({
    workspace: r.next() < 0.9 ? 'default' : 'other', allowed: r.next() < 0.1 ? [] : PROJECTS.filter(() => r.next() < 0.9),
    project: maybe(0.2, () => r.pick(PROJECTS)), action: maybe(0.3, () => r.pick(['workspace.admin_role', "odd'action", '刪除', 'none'])), actorId: maybe(0.3, () => r.pick(PEOPLE)),
    from: maybe(0.3, () => iso(r.int(60) * 86_400_000)), until: maybe(0.3, () => iso(r.int(60) * 86_400_000)), before: maybe(0.3, () => r.int(700)), limit: 1 + r.int(101),
  }));
}
const auditOracle = (rows, f) => rows.map((row, i) => ({ seq: i + 1, ...row })).filter(r => r.workspace_id === f.workspace && (r.project === null || f.allowed.includes(r.project))
  && (f.project === undefined || r.project === f.project) && (f.action === undefined || r.action === f.action) && (f.actorId === undefined || r.actor_id === f.actorId)
  && (f.from === undefined || r.at >= f.from) && (f.until === undefined || r.at < f.until) && (f.before === undefined || r.seq < f.before))
  .sort((a, b) => b.seq - a.seq).slice(0, f.limit).map(({ seq, action, actor_id, project, target_id, at, detail }) => ({ seq, action, actor_id, project, target_id, at, detail }));

const delivery = (id, more = {}) => ({ id, project: 'proj-0', conn_id: 'c1', conn_name: "Hook 'x'", kind: 'event', event: 'message.ask', card_seq: 1, card_key: 'P-1', input: { title: '標題', q: '"' }, max_tries: 2, created_at: 1000, ...more });
const message = (id, more = {}) => ({ id, author_id: 'h1', text: '訊息 ' + id, project: 'proj-0', request_id: 'r-' + id, created_at: iso(0), ...more });
const dump = async db => ({
  deliveries: plain(await db.all('SELECT * FROM flow_deliveries ORDER BY id')), templates: plain(await db.all('SELECT * FROM project_templates ORDER BY id')),
  messages: plain(await db.all('SELECT * FROM messages ORDER BY id')), notes: plain(await db.all("SELECT card_seq, at, by_id, via, text FROM card_log WHERE via = '備註' ORDER BY id")),
});
/** One fixed script of writes; returns every result so that they can be compared too. */
async function writeScript(q) {
  const log = [], row = { id: 'pt-new', name: '新範本', visibility: 'review', statuses_json: '["a"]' };
  await q.templateInsert('default', row); log.push(await q.templateFind('default', 'pt-new'));
  log.push(await q.templateUpdate('default', { ...row, name: 'someone else changed it' }, { name: 'lost' }), await q.templateUpdate('other', row, { name: 'wrong workspace' }));
  log.push(await q.templateUpdate('default', row, { name: "New 'name'", visibility: 'open', statuses_json: '[]' }), await q.templateUpdate('default', { ...row, name: "New 'name'", visibility: 'open', statuses_json: '[]' }, { retired_at: iso(0) }), await q.templateFind('default', 'pt-new'));
  await q.messageWithDeliveries(message('m1'), [delivery('d1'), delivery('d2', { created_at: 500, conn_id: null }), delivery('d1', { event: 'duplicate is ignored' })]);
  log.push(await q.deliveryDue(1000, 5), await q.deliveryDue(600, 5), await q.deliveryClaim('d1', 1000, 60), await q.deliveryClaim('d1', 1001, 60), await q.deliveryClaim('d1', 2000, 60), await q.deliveryClaim('d1', 9000, 60));
  const row1 = await q.deliveryGet('d1'); log.push({ ...row1 });
  log.push(await q.deliveryFinish({ id: 'd1', tries: 1 }, { ok: true }, null, null), await q.deliveryFinish({ id: 'd1', tries: 2 }, { ok: false, error: 'x', request: { a: 1 }, status: 503, ms: 12, replayable: true }, 'P-1', 7000), await q.deliveryClaim('d2', 5000, 60), await q.deliveryFinish({ id: 'd2', tries: 1 }, { ok: true, response: '{"ok":1}', targetHash: 'h' }, null, null));
  const meta = { id: 'in-1', project: 'proj-0', conn_id: null, conn_name: null, kind: 'test', event: 'test', tries: 2, created_at: 1 };
  log.push(await q.deliveryRecord(meta, { ok: false, error: 'first' }, 'failed'), await q.deliveryRecord({ ...meta, tries: 1 }, { ok: true }, 'ok'), await q.deliveryRecord({ ...meta, tries: 3 }, { ok: true, request: { b: 2 } }, 'ok'));
  log.push(await q.deliveryGet('in-1'), await q.deliveryExpire(2), await q.deliveryGet('in-1'));
  const a = await q.addCardNote(1, iso(0), 'h1', '第一則'), b = await q.addCardNote(1, iso(0), 'h1', 'second'); log.push(b - a, typeof a);
  return JSON.parse(JSON.stringify(log));
}

for (const platform of PLATFORMS) {
  const rows = fixtureRows(), reference = {};
  for (const [key, alternative] of forPlatform(platform)) {
    const g = `${key} ${platform}`, site = await openPlatform(platform);
    try {
      await load(site.db, rows);
      const { queries: q, guard } = alternative.open(site.native), d = control({ dialect: site.dialect, all: ([sql, args]) => site.db.all(sql, ...args) });

      await check(g, '1 audit log: 300 random filters', async () => {
        for (const f of auditFilters(300)) { const got = plain(await q.auditRows(f)); assert.deepEqual(got, auditOracle(rows.audit_log, f), JSON.stringify(f)); assert.deepEqual(got, plain(await d.auditRows(f))); }
      });
      await check(g, '2 card timing: 120 random filters, logs and steps', async () => {
        const r = random(5);
        for (let i = 0; i < 120; i++) {
          const args = [PROJECTS[r.int(3)], iso(r.int(100) * 86_400_000), { actor: r.pick(['', ...PEOPLE]), flow: r.pick(['', 'flow-a', 'none']), type: r.pick(['', '工作', '決策']) }];
          const got = plain(await q.timingCohort(...args)); assert.deepEqual(got, plain(await d.timingCohort(...args)), JSON.stringify(args));
          const ids = got.map(c => c.seq);
          const order = rowsOf => JSON.stringify(rowsOf.map(x => [x.card_seq, x.at])); // rows with the same time have no defined order
          assert.deepEqual(plain(await q.timingLogs(ids)), plain(await d.timingLogs(ids))); assert.equal(order(await q.timingSteps(ids)), order(await d.timingSteps(ids)));
        }
      });
      await check(g, '3 templates: byte order of names, retired and other workspaces hidden', async () => {
        const want = rows.project_templates.filter(t => t.workspace_id === 'default' && !t.retired_at).map(t => t.name).sort(byBytes);
        assert.deepEqual((await q.templateList('default')).map(t => t.name), want); assert.ok(want.length < NAMES.length);
      });
      await check(g, '3+4 write script: same results and same final tables as the reference', async () => {
        const log = await frozen(() => writeScript(q)), state = await dump(site.db);
        if (!reference.log) Object.assign(reference, { log, state }); // D runs first
        assert.deepEqual(log, reference.log); assert.deepEqual(state, reference.state);
      });
      await check(g, '4 delivery queue: production deliveryStore reads and finishes rows written by this alternative', async () => {
        const store = deliveryStore(site.db); await q.messageWithDeliveries(message('m9'), [delivery('d9')]);
        assert.equal((await store.claim('d9', 1000, 60)).changes, 1); assert.equal(await q.deliveryClaim('d9', 1000, 60), 0); assert.deepEqual({ ...(await store.get('d9')) }, { ...(await q.deliveryGet('d9')) });
      });
      await check(g, '4 atomic: a failing delivery also undoes the message', async () => {
        await assert.rejects(async () => q.messageWithDeliveries(message('m2'), [delivery('d3'), delivery('d4', { event: null })]));
        await assert.rejects(async () => q.messageWithDeliveries(message('m3', { request_id: 'r-m1' }), [delivery('d5')]));
        assert.deepEqual(plain(await site.db.all("SELECT id FROM messages WHERE id IN ('m2', 'm3') UNION ALL SELECT id FROM flow_deliveries WHERE id IN ('d3', 'd4', 'd5')")), []);
      });
      await check(g, '4 two workers claim the same delivery: one wins', async () => {
        await q.messageWithDeliveries(message('m6'), [delivery('d6')]);
        assert.deepEqual((await Promise.all([q.deliveryClaim('d6', 1000, 9e9), q.deliveryClaim('d6', 1000, 9e9), q.deliveryClaim('d6', 1000, 9e9)])).sort(), [0, 0, 1]);
      });

      if (key === 'A' || key === 'C') await check(g, '4 Drizzle insert that leaves out the automatic number', async () => {
        const w = key === 'C' ? wire(nativeExecFor(site.native)) : openDrizzle(site.native);
        await w.write(tx => [tx.insert(w.tables.card_log).values({ card_seq: 1, at: '', by_id: 'auto', via: '', text: '' })]);
      });

      // 5 restore lock
      const count = async () => Number((await site.db.get("SELECT (SELECT COUNT(*) FROM card_log WHERE by_id = 'late') + (SELECT COUNT(*) FROM project_templates WHERE id = 'late') + (SELECT COUNT(*) FROM messages WHERE id = 'late') AS n")).n);
      const kinds = { 'single write': () => q.templateInsert('default', { id: 'late', name: 'late', visibility: 'open', statuses_json: '[]' }), 'multi-statement write': () => q.messageWithDeliveries(message('late'), [delivery('late')]), 'INSERT … RETURNING': () => q.addCardNote(1, iso(0), 'late', 'x') };
      for (const [name, write] of Object.entries(kinds)) await check(g, `5 restore lock stops: ${name}`, async () => {
        const generation = await guard.snapshot();
        await site.db.run("INSERT INTO app_settings (key, value) VALUES ('restore_state', '{}')");
        await assert.rejects(guard.run(generation, async () => write()), { code: 'RESTORE_IN_PROGRESS' });
        await site.db.run("DELETE FROM app_settings WHERE key = 'restore_state'");
        await site.db.run("INSERT INTO app_settings (key, value) VALUES ('restore_generation', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", 'g' + Math.random());
        await assert.rejects(guard.run(generation, async () => write()), { code: 'RESTORE_CHANGED' });
        assert.equal(await count(), 0, 'the write reached the database');
      });
      await check(g, '5 writes work again after the restore', async () => { const generation = await guard.snapshot(); await guard.run(generation, async () => { for (const write of Object.values(kinds)) await write(); }); assert.equal(await count(), 3); });
      if (site.dialect === 'pg') await check(g, '5 a write that waits for a running restore is refused when the restore commits', async () => {
        const generation = await guard.snapshot(), c = await site.native.pool.connect();
        try {
          await c.query('BEGIN'); await c.query('SELECT pg_advisory_xact_lock(764138, hashtext(current_schema()))');
          let settled = false; const pending = guard.run(generation, async () => q.addCardNote(1, iso(0), 'waiting', 'x')).then(() => null, e => e).finally(() => { settled = true; });
          await new Promise(r => setTimeout(r, 150)); assert.equal(settled, false, 'did not wait for the lock');
          await c.query("INSERT INTO app_settings (key, value) VALUES ('restore_state', '{}')"); await c.query('COMMIT');
          assert.equal((await pending)?.code, 'RESTORE_IN_PROGRESS');
        } finally { c.release(); }
        assert.equal(Number((await site.db.get("SELECT COUNT(*) AS n FROM card_log WHERE by_id = 'waiting'")).n), 0);
      });
    } finally { await site.close(); }
  }
  // The product as it is now, for comparison: db.get('… RETURNING …') inside the production guard
  const site = await openPlatform(platform);
  try {
    await check(`production ${platform}`, "5 restore lock stops: INSERT … RETURNING through db.get (src/cards.js:1418 and 8 others)", async () => {
      const bound = bindRestoreWrites(site.db), generation = await bound.snapshot();
      await site.db.run("INSERT INTO app_settings (key, value) VALUES ('restore_state', '{}')");
      await assert.rejects(bound.run(generation, () => bound.db.run("INSERT INTO card_log (card_seq, at, by_id, via, text) VALUES (1, 'a', 'late', 'v', 'x')")), { code: 'RESTORE_IN_PROGRESS' });
      const note = await bound.run(generation, () => bound.db.get("INSERT INTO card_log (card_seq, at, by_id, via, text) VALUES (1, 'a', 'late', 'v', 'x') RETURNING id")).catch(() => null);
      assert.equal(note, null, 'the row was written during a restore');
    });
  } finally { await site.close(); }
}
writeResults('contract');
