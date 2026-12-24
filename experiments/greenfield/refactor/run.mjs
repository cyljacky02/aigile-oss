// Changes the schema under ALL converted statements, in both styles, and records at which stage each broken statement is noticed.
//   node codemod/extract.mjs && node codemod/run.mjs && node refactor/run.mjs   → results/refactor.json
// Native: 1,432 statements as SQL in TypeScript with Row<…> types, checked by tsc and by the checker of ADR 1 (a3).
// Drizzle: the same statements from the codemod, checked by tsc. Every returned column is also used with its original type, like a caller would.
import fs from 'node:fs'; import path from 'node:path'; import ts from 'typescript';
import { parseSync, loadModule } from 'pgsql-parser'; await loadModule();
import { openPgDb, connectPg, numbered } from '../../../src/db-pg.js';
import { check } from '../checker.mjs'; import { convert } from '../codemod/to-drizzle.mjs';
const HERE = path.resolve(import.meta.dirname, '..'), TMP = path.join(HERE, '.tmp/refactor'); fs.rmSync(TMP, { recursive: true, force: true }); fs.mkdirSync(TMP, { recursive: true });
const sites = JSON.parse(fs.readFileSync(path.join(HERE, '.tmp/sites.json'))), url = process.env.AIGILE_TEST_PG_URL;
const schemaTs = fs.readFileSync(path.join(HERE, 'schema.ts'), 'utf8'), tables = {};
for (const [, name, body] of schemaTs.matchAll(/^export const (\w+) = pgTable\("\w+", \{\n([\s\S]*?)\n\}/gm)) tables[name] = [...body.matchAll(/^\t(\w+):/gm)].map(m => m[1]);
const TS = { 16: 'number', 17: 'Uint8Array', 20: 'number', 23: 'number', 25: 'string', 1700: 'number', 114: 'string', 1009: 'string[]', 1016: 'number[]' };

const catalog = async client => { const out = {}; for (const r of (await client.query(`SELECT c.relname t, a.attname n, format_type(a.atttypid, a.atttypmod) y, a.attnotnull r FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind IN ('r','v') AND a.attnum > 0 AND a.attname <> 'rowid' AND NOT a.attisdropped ORDER BY 1, a.attnum`)).rows) (out[r.t] ??= {})[r.n] = { type: { text: 'string', bigint: 'number', bytea: 'Uint8Array' }[r.y] ?? 'string', required: r.r }; return out; };
const tablesTs = cat => 'export interface Tables {\n' + Object.entries(cat).map(([t, cols]) => `  ${t}: { ${Object.entries(cols).map(([n, c]) => `${n}: ${c.type}${c.required ? '' : ' | null'}`).join('; ')} };`).join('\n') + '\n}\n';
async function database(change) { const schema = `evalpg_ref_${process.pid}_${Math.floor(performance.now())}`; await (await openPgDb(url, { schema, legacyProjects: false })).close(); const client = await connectPg(url); await client.query(`SET search_path = ${schema}`); if (change) await client.query(change); return { client, close: async () => { await client.query(`DROP SCHEMA ${schema} CASCADE`); await client.end(); } }; }

const base = await database(), before = await catalog(base.client); await base.close();
const use = [], statements = sites.filter(s => s.texts?.length === 1 && !s.texts[0].error && s.args && !s.spread && s.args.length === s.texts[0].types.length).map((s, i) => { const t = s.texts[0]; return { i, at: s.at, how: s.how, sql: t.sql, types: t.types, columns: t.columns.filter(c => c.name !== 'rowid') }; });
const key = n => (/^\w+$/.test(n) ? n : JSON.stringify(n));
/** what the caller expects: the type the column has today */
const expected = s => { const left = /LEFT JOIN|pending_response/i.test(s.sql); return `{ ${s.columns.map(c => { const d = before[c.table]?.[c.name]; return `${key(c.name)}: ${d ? d.type + (d.required && !left ? '' : ' | null') : (TS[c.type] ?? 'unknown') + ' | null'}`; }).join('; ')} }`; };
const rowType = s => [...Map.groupBy(s.columns, c => (before[c.table]?.[c.name] ? c.table : ''))].map(([t, l]) => (!t ? `{ ${l.map(c => `${key(c.name)}: ${TS[c.type] ?? 'unknown'}`).join('; ')} }` : Object.keys(before[t]).every(c => l.some(x => x.name === c)) ? `Row<"${t}">` : `Row<"${t}", ${l.map(c => `"${c.name}"`).join(' | ')}>`)).join(' & ');
const params = s => `p: [${s.types.map(t => TS[t] ?? 'any').join(', ')}]`, args = s => s.types.map((_, i) => `p[${i}]`);
const native = ['import type { Tables } from "./tables.ts"; type Row<T extends keyof Tables, C extends keyof Tables[T] = keyof Tables[T]> = Pick<Tables[T], C>; type Statement = [string, unknown[]];', 'declare const db: { get<R>(sql: string, ...a: unknown[]): Promise<R | null>; all<R>(sql: string, ...a: unknown[]): Promise<R[]>; run(sql: string, ...a: unknown[]): Promise<{ changes: number }> };'];
const drizzle = [], imports = new Set();
for (const s of statements) {
  const text = JSON.stringify(s.sql.replace(/\s+/g, ' ').trim()), order = [...s.sql.matchAll(/\$(\d+)/g)].map(m => +m[1] - 1);
  const inputs = [JSON.stringify(s.sql.replace(/\s+/g, ' ').trim().replace(/\$\d+/g, '?')), ...order.map(n => `p[${n}]`)]; void text;
  native.push(s.columns.length ? `export const q${s.i} = async (${params(s)}) => { const rows: ${expected(s)}[] = await db.all<${rowType(s)}>(${inputs.join(', ')}); return rows; };` : `export const q${s.i} = async (${params(s)}) => { await db.run(${inputs.join(', ')}); };`);
  const c = convert(s.sql, { tables, columns: s.columns, types: s.types, param: (n, inSql) => (inSql && [1009, 1016].includes(s.types[n - 1]) ? `sql.param(p[${n - 1}])` : `p[${n - 1}]`) }); s.kind = c.kind; s.uses = c.imports; c.imports.forEach(x => imports.add(x));
  // a computed value may be NULL in the caller's type; db.execute returns { rows }
  drizzle.push(`export const q${s.i} = async (${params(s)}) => { ${c.setup.join(' ')} ${s.columns.length ? `const rows: ${expected(s)}[] = ${c.kind === 'raw' ? `(await ${c.code}).rows` : `await ${c.code}`}; return rows;` : `await ${c.code};`} };`);
}
const head = ['import { ' + [...imports].filter(x => !x.startsWith('t:') && x !== 'alias').join(', ') + ' } from "drizzle-orm";', 'import { alias } from "drizzle-orm/pg-core"; import { drizzle } from "drizzle-orm/node-postgres"; import { ' + [...imports].filter(x => x.startsWith('t:')).map(x => x.slice(2)).join(', ') + ' } from "./schema.ts"; const db = drizzle.mock();'];
fs.writeFileSync(path.join(TMP, 'native.ts'), native.join('\n')); fs.writeFileSync(path.join(TMP, 'drizzle.ts'), [...head, ...drizzle].join('\n')); fs.symlinkSync(path.join(HERE, 'node_modules'), path.join(TMP, 'node_modules'));
const OPTIONS = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, strict: true, noEmit: true, allowImportingTsExtensions: true, skipLibCheck: true, types: ['node'] };
const idsOf = (file, positions) => { const lines = fs.readFileSync(file, 'utf8').split('\n'); return new Set(positions.map(l => /^export const q(\d+) /.exec(lines[l])?.[1]).filter(Boolean).map(Number)); };
function compile(file) { const p = ts.createProgram([file], OPTIONS), d = [...p.getSemanticDiagnostics(p.getSourceFile(file)), ...p.getSyntacticDiagnostics(p.getSourceFile(file))]; const ids = idsOf(file, d.map(x => x.file.getLineAndCharacterOfPosition(x.start).line));
  // an import that no longer exists stops the whole file: every statement that uses the name is noticed
  for (const x of d) { const gone = /has no exported member (?:named )?'(\w+)'/.exec(ts.flattenDiagnosticMessageText(x.messageText, ' '))?.[1]; if (gone) for (const s of statements) if (s.uses.includes('t:' + gone)) ids.add(s.i); }
  return { program: p, ids, messages: d.map(x => [...idsOf(file, [x.file.getLineAndCharacterOfPosition(x.start).line])][0] + ' ' + ts.flattenDiagnosticMessageText(x.messageText, ' ').slice(0, 300)) }; }

const col = (table, from, to) => s => s.replace(new RegExp(`(export const ${table} = pgTable\\([\\s\\S]*?\\n\\]\\);|export const ${table} = pgTable\\([\\s\\S]*?\\n\\}\\);)`), block => { const out = block.replace(from, to); if (out === block) throw new Error('no change in ' + table); return out; });
const SCENARIOS = [
  { name: 'Rename a column: cards.owner_id → assignee_id', sql: 'ALTER TABLE cards RENAME owner_id TO assignee_id', ts: s => col('cards', /\bowner_id\b/g, 'assignee_id')(s) },
  { name: 'Rename a column: messages.author_id → sender_id', sql: 'ALTER TABLE messages RENAME author_id TO sender_id', ts: s => col('messages', /\bauthor_id\b/g, 'sender_id')(s) },
  { name: 'Drop a column: docs.kb_card', sql: 'ALTER TABLE docs DROP kb_card', ts: s => col('docs', /\tkb_card:.*\n/, '')(s) },
  { name: 'Change a type: cards.version bigint → text', sql: 'ALTER TABLE cards ALTER version DROP DEFAULT, ALTER version TYPE text', ts: s => col('cards', /\tversion: bigint.*\n/, '\tversion: text().notNull(),\n')(s) },
  { name: 'Add a required column: card_log.source', sql: 'ALTER TABLE card_log ADD source text NOT NULL', ts: s => col('card_log', /\n(\tcard_seq:)/, '\n\tsource: text().notNull(),\n$1')(s), required: ['card_log', 'source'] },
  { name: 'A column may now be NULL: cards.title', sql: 'ALTER TABLE cards ALTER title DROP NOT NULL', ts: s => col('cards', /\ttitle: .*\n/, '\ttitle: text(),\n')(s), nullable: ['cards', 'title'] },
  { name: 'Rename a table: card_msgs → card_messages', sql: 'ALTER TABLE card_msgs RENAME TO card_messages', ts: s => s.replace('export const card_msgs = pgTable("card_msgs"', 'export const card_messages = pgTable("card_messages"') },
  { name: 'Change a relation: card_links points to cards.uid instead of cards.seq', sql: 'ALTER TABLE card_links DROP CONSTRAINT card_links_from_seq_fkey, DROP CONSTRAINT card_links_to_seq_fkey; ALTER TABLE card_links ALTER from_seq TYPE text, ALTER to_seq TYPE text', ts: s => col('card_links', /\t(from_seq|to_seq): bigint\([^\n]*\n/g, '\t$1: text().notNull(),\n')(s) },
];
/** statements that are really wrong after the change, decided without either tool under test */
async function truth(sc, client) {
  const bad = new Map();
  for (const s of statements) {
    try { await client.query('SAVEPOINT x'); } catch { /* no transaction */ }
    const name = `t${s.i}`; try { await client.query(`PREPARE ${name} AS ${s.sql}`); const types = (await client.query('SELECT parameter_types::oid[]::int8[] AS t FROM pg_prepared_statements WHERE name = $1', [name])).rows[0].t.map(Number); await client.query(`DEALLOCATE ${name}`); if (types.some((t, i) => t !== s.types[i] && !(t === 0))) bad.set(s.i, 'value has the wrong type'); } catch (e) { bad.set(s.i, e.message); }
    if (sc.required && !bad.has(s.i)) { const st = parseSync(s.sql).stmts[0].stmt.InsertStmt; if (st?.relation.relname === sc.required[0] && !st.cols.some(c => c.ResTarget.name === sc.required[1])) bad.set(s.i, 'NOT NULL column missing: fails when it runs'); }
    if (sc.nullable && s.columns.some(c => c.table === sc.nullable[0] && c.name === sc.nullable[1])) bad.set(s.i, 'caller does not expect NULL');
    if (!bad.has(s.i)) for (const c of s.columns) { const d = before[c.table]?.[c.name], now = sc.after[c.table]?.[c.name]; if (d && !now && sc.after[c.table]) bad.set(s.i, 'the column the caller reads is gone'); if (d && now && d.type !== now.type) bad.set(s.i, 'caller expects another type'); }
  }
  return bad;
}
const out = []; let noise = null;
for (const sc of [{ name: 'No change (false alarms)', sql: '', ts: s => s }, ...SCENARIOS]) {
  const { client, close } = await database(sc.sql); sc.after = await catalog(client);
  fs.writeFileSync(path.join(TMP, 'tables.ts'), tablesTs(sc.after)); fs.writeFileSync(path.join(TMP, 'schema.ts'), sc.ts(schemaTs));
  const bad = await truth(sc, client), n = compile(path.join(TMP, 'native.ts')), d = compile(path.join(TMP, 'drizzle.ts'));
  const { problems } = await check(n.program, [path.join(TMP, 'native.ts')], { numbered, client }), found = idsOf(path.join(TMP, 'native.ts'), problems.map(p => +/native\.ts:(\d+)/.exec(p)[1] - 1));
  // 12 more lines that ADR 1's checker does not have: an INSERT that leaves out a required column
  const needed = Map.groupBy((await client.query("SELECT c.relname t, a.attname n FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'r' AND a.attnum > 0 AND a.attnotnull AND NOT a.atthasdef AND a.attidentity = '' AND NOT a.attisdropped")).rows, r => r.t);
  const extended = new Set(); for (const s of statements) { const m = /^\s*INSERT INTO (\w+)\s*\(([^)]*)\)/i.exec(s.sql); if (m && needed.get(m[1])?.some(r => !m[2].split(',').map(x => x.trim()).includes(r.n))) extended.add(s.i); }
  await close();
  if (!noise) { noise = new Set([...n.ids, ...found, ...d.ids]); console.log('left out, already reported without a change:', noise.size); for (const m of d.messages.slice(0, +process.env.SHOW || 0)) console.log('  ', statements[+m.split(' ')[0]]?.at, m); }
  for (const set of [n.ids, found, d.ids, bad]) for (const i of noise) set.delete(i);
  const hit = set => [...bad.keys()].filter(i => set.has(i)).length, both = new Set([...n.ids, ...found]), missedD = [...bad.keys()].filter(i => !d.ids.has(i)), missedN = [...bad.keys()].filter(i => !both.has(i));
  const row = { scenario: sc.name, broken: bad.size, native: { tsc: hit(n.ids), checker: hit(found), either: hit(both), withRequiredColumnCheck: hit(new Set([...both, ...extended])), requiredFalseAlarms: [...extended].filter(i => !bad.has(i) && !noise.has(i)).length, missed: missedN.length, falseAlarms: [...both].filter(i => !bad.has(i)).length }, drizzle: { tsc: hit(d.ids), missed: missedD.length, missedByKind: Object.fromEntries([...Map.groupBy(missedD, i => statements[i].kind)].map(([k, l]) => [k, l.length])), falseAlarms: [...d.ids].filter(i => !bad.has(i)).length }, examples: { native: missedN.slice(0, 3).map(i => [statements[i].at, bad.get(i), statements[i].sql.replace(/\s+/g, ' ').slice(0, 160)]), drizzle: missedD.slice(0, 5).map(i => [statements[i].at, statements[i].kind, bad.get(i), statements[i].sql.replace(/\s+/g, ' ').slice(0, 160)]), falseDrizzle: [...d.ids].filter(i => !bad.has(i)).slice(0, 4).map(i => [statements[i].at, statements[i].sql.replace(/\s+/g, ' ').slice(0, 160)]) } };
  out.push(row); console.log(sc.name, JSON.stringify({ broken: row.broken, native: row.native, drizzle: row.drizzle }));
}

// Rename in the editor: the TypeScript language service, as VS Code's F2 does it
fs.writeFileSync(path.join(TMP, 'schema.ts'), schemaTs); fs.writeFileSync(path.join(TMP, 'tables.ts'), tablesTs(before));
const files = Object.fromEntries(['drizzle.ts', 'schema.ts'].map(f => [path.join(TMP, f), fs.readFileSync(path.join(TMP, f), 'utf8')])), service = ts.createLanguageService({ getScriptFileNames: () => Object.keys(files), getScriptVersion: () => '1', getScriptSnapshot: f => (ts.sys.fileExists(f) ? ts.ScriptSnapshot.fromString(files[f] ?? ts.sys.readFile(f)) : undefined), getCurrentDirectory: () => TMP, getCompilationSettings: () => OPTIONS, getDefaultLibFileName: o => ts.getDefaultLibFilePath(o), fileExists: ts.sys.fileExists, readFile: ts.sys.readFile, readDirectory: ts.sys.readDirectory, directoryExists: ts.sys.directoryExists, getDirectories: ts.sys.getDirectories, realpath: ts.sys.realpath });
const rename = [];
for (const [table, from, to] of [['cards', 'owner_id', 'assignee_id'], ['messages', 'author_id', 'sender_id'], ['card_log', 'by_id', 'actor_id']]) {
  const file = path.join(TMP, 'schema.ts'), pos = schemaTs.indexOf(`\t${from}:`, schemaTs.indexOf(`export const ${table} = `)) + 1, t0 = performance.now();
  const refs = service.findReferences(file, pos)?.flatMap(r => r.references) ?? [], locs = service.findRenameLocations(file, pos, false, false, { providePrefixAndSuffixTextForRename: true }) ?? [], ms = Math.round(performance.now() - t0), text = { ...files };
  for (const [f, list] of Map.groupBy(locs, l => l.fileName)) for (const l of list.sort((a, b) => b.textSpan.start - a.textSpan.start)) text[f] = text[f].slice(0, l.textSpan.start) + (l.prefixText ?? '') + to + (l.suffixText ?? '') + text[f].slice(l.textSpan.start + l.textSpan.length);
  for (const [f, t] of Object.entries(text)) fs.writeFileSync(f, t);
  // callers' type literals are written out in this experiment, so they are renamed here by hand
  const left = new Set([...compile(path.join(TMP, 'drizzle.ts')).ids].filter(i => !noise.has(i))), inText = statements.filter(s => new RegExp(`\\b${from}\\b`).test(s.sql)), { client, close } = await database(`ALTER TABLE ${table} RENAME ${from} TO ${to}`), bad = await truth({ after: before }, client); await close();
  const selects = i => statements[i].columns.some(c => c.table === table && c.name === from);
  rename.push({ column: `${table}.${from}`, editorReferences: refs.length, editorRenames: locs.length, ms, statementsAffected: bad.size, stillWrongAfterRename: { callersOnly: [...left].filter(selects).length, query: [...left].filter(i => !selects(i)).length, rawSql: [...bad.keys()].filter(i => statements[i].kind === 'raw').length }, nativeTextMatches: inText.length, nativeMatchesOfOtherTables: inText.filter(s => !bad.has(s.i)).length });
  console.log(JSON.stringify(rename.at(-1)));
}
fs.writeFileSync(path.join(HERE, 'results/refactor.json'), JSON.stringify({ statements: statements.length, leftOut: noise.size, scenarios: out, rename }, null, 1));
