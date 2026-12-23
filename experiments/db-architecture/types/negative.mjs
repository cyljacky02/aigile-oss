// Which mistakes does the compiler catch? Each snippet is a mistake; the matching correct code must compile.
import ts from 'typescript';
import path from 'node:path';
import fs from 'node:fs';
import { HERE, results, writeResults } from '../lib/lab.mjs';

const HEAD = {
  D: 'import type { Exec, Statement } from "../shared/contract.ts";\nimport type { Tables } from "../shared/tables.ts";\ndeclare const db: Exec;\nconst all = <Row>(sql: string, ...args: unknown[]) => db.all<Row>([sql, args]);\n',
  B: 'import type { Kysely } from "kysely";\nimport { sql } from "kysely";\nimport type { Database } from "../b-kysely/queries.ts";\ndeclare const db: Kysely<Database>;\n',
  C: 'import type { Orm } from "../a-drizzle/queries.ts";\nimport { eq, sql } from "drizzle-orm";\nimport { audit_log, cards, card_flows } from "../a-drizzle/schema.sqlite.ts";\ndeclare const db: Orm;\n',
};
const AUDIT = 'Pick<Tables["audit_log"], "seq" | "action" | "actor_id">';
const ok = { // correct code
  D: `export async function f() { const [r] = await all<${AUDIT}>("SELECT seq, action, actor_id FROM audit_log WHERE actor_id = ?", "x"); const n: number = r.seq; return n; }`,
  B: `export async function f() { const [r] = await db.selectFrom("audit_log").select(["seq", "action", "actor_id"]).where("actor_id", "=", "x").execute(); const n: number = r.seq; return n; }`,
  C: `export async function f() { const [r] = await db.select({ seq: audit_log.seq, actor_id: audit_log.actor_id }).from(audit_log).where(eq(audit_log.actor_id, "x")); const n: number = r.seq; return n; }`,
};
const cases = {
  'misspelled column in SELECT': { D: 'all<Tables["audit_log"]>("SELECT seqq FROM audit_log");', B: 'db.selectFrom("audit_log").select("seqq");', C: 'db.select({ a: audit_log.seqq }).from(audit_log);' },
  'misspelled column in WHERE': { D: 'all("SELECT seq FROM audit_log WHERE actr = ?", "x");', B: 'db.selectFrom("audit_log").select("seq").where("actr", "=", "x");', C: 'db.select().from(audit_log).where(eq(audit_log.actr, "x"));' },
  'misspelled table': { D: 'all("SELECT seq FROM audit_logs");', B: 'db.selectFrom("audit_logs").select("seq");', C: 'db.select().from(audit_logs);' },
  'wrong type compared with a column': { D: 'all("SELECT seq FROM audit_log WHERE seq = ?", new Date());', B: 'db.selectFrom("audit_log").select("seq").where("seq", "=", new Date());', C: 'db.select().from(audit_log).where(eq(audit_log.seq, new Date()));' },
  'INSERT without a required column': { D: 'db.write([["INSERT INTO audit_log (action) VALUES (?)", ["x"]]]);', B: 'db.insertInto("audit_log").values({ action: "x" });', C: 'db.insert(audit_log).values({ action: "x" });' },
  'NULL into a NOT NULL column': { D: 'db.write([["UPDATE cards SET title = ?", [null]]]);', B: 'db.updateTable("cards").set({ title: null });', C: 'db.update(cards).set({ title: null });' },
  'unknown column in UPDATE': { D: 'db.write([["UPDATE cards SET titel = ?", ["x"]]]);', B: 'db.updateTable("cards").set({ titel: "x" });', C: 'db.update(cards).set({ titel: "x" });' },
  'nullable column used as text': { D: `(async () => { const [r] = await all<${AUDIT}>("SELECT seq, action, actor_id FROM audit_log"); r.actor_id.length; })();`, B: '(async () => { const r = await db.selectFrom("audit_log").select("actor_id").executeTakeFirstOrThrow(); r.actor_id.length; })();', C: '(async () => { const [r] = await db.select({ actor_id: audit_log.actor_id }).from(audit_log); r.actor_id.length; })();' },
  'reading a column that was not selected': { D: 'all<Tables["audit_log"]>("SELECT seq FROM audit_log").then(([r]) => r.action.length);', B: 'db.selectFrom("audit_log").select("seq").execute().then(([r]) => r.action);', C: 'db.select({ seq: audit_log.seq }).from(audit_log).then(([r]) => r.action);' },
  'LEFT JOIN column used without a null check': { D: 'all<Tables["card_flows"]>("SELECT f.flow_id FROM cards c LEFT JOIN card_flows f ON f.card_seq = c.seq").then(([r]) => r.flow_id.length);', B: 'db.selectFrom("cards as c").leftJoin("card_flows as f", "f.card_seq", "c.seq").select("f.flow_id").execute().then(([r]) => r.flow_id.length);', C: 'db.select({ flow_id: card_flows.flow_id }).from(cards).leftJoin(card_flows, eq(card_flows.card_seq, cards.seq)).then(([r]) => r.flow_id.length);' },
  'misspelled column inside a raw sql fragment': { D: 'all("SELECT json_extract(detial, \'$.a\') FROM audit_log");', B: 'db.selectFrom("audit_log").select("seq").where(sql<boolean>`json_extract(detial, \'$.a\') = 1`);', C: 'db.select().from(audit_log).where(sql`json_extract(detial, \'$.a\') = 1`);' },
};
const options = { ...ts.parseJsonConfigFileContent(ts.readConfigFile(path.join(HERE, 'tsconfig.json'), ts.sys.readFile).config, ts.sys, HERE).options };
const files = new Map();
for (const alt of ['D', 'B', 'C']) { files.set(path.join(HERE, 'types', `ok-${alt}.ts`), HEAD[alt] + ok[alt]); let i = 0; for (const c of Object.values(cases)) files.set(path.join(HERE, 'types', `case-${alt}-${i++}.ts`), HEAD[alt] + 'export {};\n' + c[alt]); }
// Drizzle's PostgreSQL side: the shared query code only type-checks because the PostgreSQL schema is cast to the SQLite one
files.set(path.join(HERE, 'types', 'pg-cast.ts'), 'import type { Orm } from "../a-drizzle/queries.ts";\nimport * as pgTables from "../a-drizzle/schema.pg.ts";\ndeclare const db: Orm;\nexport const q = db.select().from(pgTables.audit_log);');
files.set(path.join(HERE, 'types', 'pg-hidden.ts'), 'import { openDrizzle } from "../a-drizzle/native.ts";\nconst { orm, tables } = openDrizzle({});\nexport const f = async () => (await orm.select().from(tables.audit_log))[0].rowid;');
const host = ts.createCompilerHost(options), read = host.readFile, exists = host.fileExists, source = host.getSourceFile;
host.fileExists = f => files.has(path.resolve(f)) || exists(f); host.readFile = f => files.get(path.resolve(f)) ?? read(f);
host.getSourceFile = (f, ...a) => (files.has(path.resolve(f)) ? ts.createSourceFile(f, files.get(path.resolve(f)), a[0], true) : source(f, ...a));
const program = ts.createProgram([...files.keys()], options, host);
const errors = name => { const sf = program.getSourceFile(path.join(HERE, 'types', name)); return [...program.getSyntacticDiagnostics(sf), ...program.getSemanticDiagnostics(sf)].map(d => ts.flattenDiagnosticMessageText(d.messageText, ' ').slice(0, 110)); };
for (const alt of ['D', 'B', 'C']) { const e = errors(`ok-${alt}.ts`); if (e.length) throw new Error(`${alt} correct code does not compile: ${e}`); }
let i = 0;
for (const name of Object.keys(cases)) { const row = {}; for (const alt of ['D', 'B', 'C']) { const e = errors(`case-${alt}-${i}.ts`); row[alt] = e.length ? 'caught' : 'missed'; results.push({ group: `types ${alt === 'C' ? 'A and C' : alt}`, name, status: e.length ? 'PASS' : 'FAIL', note: e[0] || 'compiles' }); } console.log(name.padEnd(46), 'D', row.D, '| B', row.B, '| A/C', row.C); i++; }
console.log('PostgreSQL table in the shared Drizzle query code without a cast:', errors('pg-cast.ts')[0] ? 'does not compile' : 'compiles');
console.log("Drizzle's cast hides the PostgreSQL-only rowid column from the types:", errors('pg-hidden.ts')[0] || 'visible');
writeResults('types');
