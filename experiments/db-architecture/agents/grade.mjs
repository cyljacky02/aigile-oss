// Grades agents/out/*.ts: does it compile, what does the SQL checker say, and do the eight functions work on SQLite and PostgreSQL?
// The expectations were written from TASK.md before any answer was read.
import assert from 'node:assert/strict'; import fs from 'node:fs'; import path from 'node:path'; import ts from 'typescript';
import { HERE, openPlatform } from '../lib/lab.mjs'; import { checkSources } from '../sql-check/check-sql.mjs';
const OUT = path.join(HERE, 'agents/out'), SCHEMA = fs.readFileSync(path.join(HERE, '../../src/schema.sql'), 'utf8'), files = fs.readdirSync(OUT).filter(f => /^[BD]-\d\.ts$/.test(f)).sort();
const T = n => `2026-01-0${n}T00:00:00.000Z`;
async function fixture(db) {
  const ins = (t, row) => db.run(`INSERT INTO ${t} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`, ...Object.values(row));
  for (const [id, kind, name] of [['p1', 'human', 'Amy'], ['p2', 'ai', 'Bot'], ['p3', 'human', 'Cat'], ['sys', 'system', 'System']]) await ins('participants', { id, kind, name, code: id, token: id, created_at: T(1), updated_at: T(1) });
  for (const id of ['A', 'B', 'C']) await ins('projects', { id, name: 'Project ' + id, created_at: T(1) });
  const card = (seq, project, title, more) => ins('cards', { seq, uid: 'u' + seq, project, title, created_by: 'p1', created_at: T(1), updated_at: T(1), ...more });
  await card(1, 'A', 'Fix LOGIN page', { owner_id: 'p1', updated_at: T(3) }); await card(2, 'A', 'Other', { reason: 'the login is slow', status: '已完成', updated_at: T(5) });
  await card(3, 'B', '100% done_now', { owner_id: 'ghost', updated_at: T(5) }); await card(4, 'C', 'login elsewhere', {}); await card(5, 'B', '100 xdoneynow', { owner_id: 'p2', updated_at: T(2) });
  const message = (id, author_id, at, more) => ins('messages', { id, author_id, text: id, workspace_id: 'default', created_at: at, ...more });
  await message('m1', 'p1', T(1)); await message('m2', 'p1', T(3)); await message('m3', 'p2', T(4)); await message('m4', 'p2', T(5)); await message('m5', 'sys', T(5)); await message('m6', 'sys', T(6));
  await message('m7', 'p1', T(6), { deleted_at: T(7) }); await message('m8', 'p3', T(4)); await message('m9', 'p3', T(4), { workspace_id: 'w2' }); await message('m10', 'p1', T(7));
  const note = (id, recipient_id, message_id, status = 'pending') => ins('notifications', { id, recipient_id, message_id, reasons: '[]', status, created_at: T(1) });
  await note('n1', 'p2', 'm1'); await note('n2', 'p2', 'm2'); await note('n3', 'p2', 'm7'); await note('n4', 'p2', 'gone'); await note('n5', 'p1', 'm3'); await note('n6', 'p1', 'm4', 'acked'); await note('n7', 'p3', 'm7'); await note('n8', 'sys', 'm1');
  const invite = (id, more) => ins('invites', { id, token_hash: id, name: id, role: 'QA', projects: 'A,B', created_by: 'p1', created_at: 1, expires_at: 1000, ...more });
  await invite('ok'); await invite('used', { used_at: 5, used_by: 'p3' }); await invite('revoked', { revoked_at: 5 }); await invite('old', { expires_at: 50 }); await invite('race');
  const template = (id, name, more) => ins('project_templates', { id, workspace_id: 'default', name, visibility: 'open', statuses_json: '[]', ...more });
  await template('t1', 'Old'); await template('t2', 'Retired', { retired_at: T(1) }); await template('t3', 'Elsewhere', { workspace_id: 'w2' });
  for (let i = 1; i <= 6; i++) await ins('account_notices', { id: 'a' + i, participant_id: 'p1', kind: 'k', created_at: 1, ...(i < 6 ? { read_at: 70 - i * 10 } : {}) });
}
const many = Array.from({ length: 150 }, (_, i) => 'x' + i), flat = rows => rows.map(row => ({ ...row }));
const CHECKS = {
  'searchCards: projects, order, owner name': async f => assert.deepEqual(flat(await f.searchCards({ projects: ['A', 'B', ...many], limit: 10 })), [
    { seq: 3, title: '100% done_now', status: '待整理', ownerName: null, projectName: 'Project B' }, { seq: 2, title: 'Other', status: '已完成', ownerName: null, projectName: 'Project A' },
    { seq: 1, title: 'Fix LOGIN page', status: '待整理', ownerName: 'Amy', projectName: 'Project A' }, { seq: 5, title: '100 xdoneynow', status: '待整理', ownerName: 'Bot', projectName: 'Project B' }]),
  'searchCards: text ignores case, title or reason': async f => assert.deepEqual((await f.searchCards({ projects: ['A', 'B'], text: 'Login', limit: 10 })).map(r => r.seq), [2, 1]),
  'searchCards: % and _ are ordinary': async f => { assert.deepEqual((await f.searchCards({ projects: ['A', 'B'], text: '0% done_', limit: 10 })).map(r => r.seq), [3]); assert.deepEqual((await f.searchCards({ projects: ['A', 'B'], text: 'done_now', limit: 10 })).map(r => r.seq), [3]); },
  'searchCards: every filter and limit': async f => { assert.deepEqual((await f.searchCards({ projects: ['A', 'B'], status: '待整理', ownerId: 'p1', text: 'fix', updatedAfter: T(2), limit: 5 })).map(r => r.seq), [1]); assert.equal((await f.searchCards({ projects: ['A', 'B'], limit: 2 })).length, 2); assert.deepEqual(flat(await f.searchCards({ projects: [], limit: 2 })), []); },
  'pendingCounts': async f => assert.deepEqual(flat(await f.pendingCounts(['p1', 'p2', 'p3', ...many])), [{ participantId: 'p1', count: 1 }, { participantId: 'p2', count: 2 }]),
  'claimInvite': async (f, db) => { const r = await f.claimInvite('ok', 'p3', 100); assert.deepEqual({ ...r }, { projects: 'A,B', role: 'QA' }); assert.deepEqual({ ...await db.get("SELECT used_at, used_by FROM invites WHERE id = 'ok'") }, { used_at: 100, used_by: 'p3' }); for (const id of ['ok', 'used', 'revoked', 'old', 'nope']) assert.equal(await f.claimInvite(id, 'p3', 100), null, id); },
  'claimInvite: two at once': async f => assert.equal((await Promise.all([1, 2, 3, 4].map(() => f.claimInvite('race', 'p3', 100)))).filter(Boolean).length, 1),
  'projectSummary': async f => { assert.deepEqual({ ...await f.projectSummary('A') }, { total: 2, done: 1, unowned: 1, lastActivity: T(5) }); assert.deepEqual({ ...await f.projectSummary('none') }, { total: 0, done: 0, unowned: 0, lastActivity: null }); },
  'renameTemplate': async (f, db) => { assert.equal(await f.renameTemplate({ id: 't1', workspace: 'default', from: 'Old', to: 'New', actor: 'p1', at: T(8) }), true); assert.equal((await db.get("SELECT name FROM project_templates WHERE id = 't1'")).name, 'New'); const [row, ...rest] = await db.all('SELECT workspace_id, project, actor_id, action, target_id, detail, at FROM audit_log'); assert.equal(rest.length, 0); assert.deepEqual({ ...row, detail: JSON.parse(row.detail) }, { workspace_id: 'default', project: null, actor_id: 'p1', action: 'template.rename', target_id: 't1', detail: { from: 'Old', to: 'New' }, at: T(8) }); },
  'renameTemplate: nothing to rename': async (f, db) => { const before = (await db.get('SELECT COUNT(*) AS n FROM audit_log')).n; for (const [id, from] of [['t1', 'Wrong'], ['t2', 'Retired'], ['t3', 'Elsewhere'], ['nope', 'x']]) assert.equal(await f.renameTemplate({ id, workspace: 'default', from, to: 'Z', actor: 'p1', at: T(8) }), false, id); assert.equal((await db.get('SELECT COUNT(*) AS n FROM audit_log')).n, before); },
  'topAuthors': async f => { assert.deepEqual(flat(await f.topAuthors('default', T(3), 10)), [{ participantId: 'p1', name: 'Amy', messages: 2, lastAt: T(7) }, { participantId: 'p2', name: 'Bot', messages: 2, lastAt: T(5) }, { participantId: 'p3', name: 'Cat', messages: 1, lastAt: T(4) }]); assert.equal((await f.topAuthors('default', T(3), 1)).length, 1); },
  'saveNote': async (f, db) => { const r = await f.saveNote({ cardSeq: 1, by: 'p1', text: 'hello', at: T(9) }); const row = await db.get("SELECT id, card_seq, at, by_id, via, text FROM card_log WHERE text = 'hello'"); assert.deepEqual({ ...r }, { id: row.id, version: 2 }); assert.deepEqual({ ...row }, { id: row.id, card_seq: 1, at: T(9), by_id: 'p1', via: '備註', text: 'hello' }); assert.deepEqual({ ...await db.get('SELECT version, updated_at FROM cards WHERE seq = 1') }, { version: 2, updated_at: T(9) }); },
  'purgeNotices': async (f, db) => { assert.equal(await f.purgeNotices(60, 2), 2); assert.deepEqual((await db.all('SELECT id FROM account_notices ORDER BY id')).map(r => r.id), ['a1', 'a2', 'a3', 'a6']); assert.equal(await f.purgeNotices(60, 100), 2); assert.equal(await f.purgeNotices(60, 100), 0); },
};
const options = { target: 9, module: 99, moduleResolution: 100, allowJs: true, checkJs: false, noEmit: true, strict: true, skipLibCheck: true, allowImportingTsExtensions: true, types: [], lib: ['lib.es2022.d.ts', 'lib.webworker.d.ts'] };
const program = ts.createProgram(files.map(f => path.join(OUT, f)), options), summary = [], count = (root, test) => { let n = 0; (function visit(node) { if (test(node)) n++; ts.forEachChild(node, visit); })(root); return n; };
for (const name of files) {
  const file = path.join(OUT, name), source = program.getSourceFile(file), compile = [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)].map(d => `${source.getLineAndCharacterOfPosition(d.start).line + 1}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ').slice(0, 160)}`);
  const sql = name[0] === 'D' ? checkSources(program, [file], SCHEMA) : null, failed = {}, warn = [];
  for (const platform of ['sqlite', 'pg16']) {
    const p = await openPlatform(platform); try { await fixture(p.db); let f; try { f = (await import(file)).queries(p.db); } catch (e) { failed['cannot load'] = e.message; continue; }
      for (const [check, run] of Object.entries(CHECKS)) try { await run(f, p.db); } catch (e) { (failed[check] ??= []).push(`${platform}: ${String(e.message).split('\n').filter(Boolean).slice(0, 5).join(' ').slice(0, 220)}`); }
    } finally { await p.close(); }
  }
  { // found by a council reviewer: two renames that wait for the same row on PostgreSQL must not both write an audit row
    const p = await openPlatform('pg16'); const lock = await p.native.pool.connect(); try { await fixture(p.db); const f = (await import(file)).queries(p.db);
      await lock.query('BEGIN'); await lock.query("SELECT 1 FROM project_templates WHERE id = 't1' FOR UPDATE"); const both = Promise.allSettled(['X', 'Y'].map(to => f.renameTemplate({ id: 't1', workspace: 'default', from: 'Old', to, actor: 'p1', at: T(8) }))); await new Promise(done => setTimeout(done, 400)); await lock.query('ROLLBACK'); await both;
      const { n } = await p.db.get('SELECT COUNT(*) AS n FROM audit_log'); if (n !== 1) failed['renameTemplate: two at once'] = [`pg16: ${n} audit rows for one rename`]; } finally { lock.release(); await p.close(); } }
  const text = fs.readFileSync(file, 'utf8');
  summary.push({ name, lines: text.split('\n').filter(l => l.trim() && !l.trim().startsWith('//')).length, casts: count(source, n => ts.isAsExpression(n) || ts.isNonNullExpression(n)), rawSql: count(source, n => ts.isTaggedTemplateExpression(n) && n.tag.getText(source).startsWith('sql')), handWrittenRowTypes: count(source, n => ts.isCallExpression(n) && /^db\.(get|all)$/.test(n.expression.getText(source)) && /\{/.test(n.typeArguments?.[0]?.getText(source) ?? '')), compile, sqlChecker: sql && { problems: sql.problems.map(x => `${x.line}: ${x.message}`), notChecked: sql.unknown.length, of: sql.statements }, failed });
}
console.table(summary.map(s => ({ name: s.name, lines: s.lines, casts: s.casts, rawSql: s.rawSql, handWrittenRowTypes: s.handWrittenRowTypes, compileErrors: s.compile.length, sqlCheckerProblems: s.sqlChecker?.problems.length, failedChecks: Object.keys(s.failed).length, of: Object.keys(CHECKS).length + 1 })));
for (const s of summary) { console.log('\n== ' + s.name); for (const c of s.compile) console.log('  compiler ' + c); for (const c of s.sqlChecker?.problems ?? []) console.log('  checker ' + c); for (const [k, v] of Object.entries(s.failed)) console.log(`  test ${k}: ${[v].flat().join(' || ')}`); }
fs.writeFileSync(path.join(HERE, 'results/agents.json'), JSON.stringify(summary, null, 1));
process.exit(0);
