// Experiment 5: one SQL mistake at a time in the four ported modules. Who notices before anything runs?
//   A        the TypeScript compiler, with types generated from the database
//   A+check  the same plus mistakes/check-pg.mjs
//   B        the TypeScript compiler with Drizzle 0.45.4;  B rc: with 1.0.0-rc.6
// The mistakes are of the same kinds as in ../db-architecture/types/mutations.mjs; the places come from each version's own code, so the numbers of places differ.
import fs from 'node:fs'; import path from 'node:path'; import ts from 'typescript';
import { HERE, nativeDb, save } from '../lib/lab.mjs'; import { checkSources, openPg, OPTIONS } from './check-pg.mjs'; import { queryToPg } from '../../../src/sql-pg.js'; import { placesFor } from './places.mjs';
const MODULES = ['audit-log', 'login-attempts', 'project-templates', 'recovery'], EVERY = Number(process.env.EVERY) || 1;
const db = await nativeDb('pg16', { max: 1 }), mistakes = await placesFor(db);
const results = [], pg = await openPg(db.pool);
// Unseen: three production modules that the checker was never adjusted to, still with ? and therefore through the translator
const UNSEEN = ['join', 'human-intros', 'force-stop'];
for (const option of (process.env.EVAL_OPTIONS || 'A,B,B rc,unseen').split(',')) for (const name of option === 'unseen' ? UNSEEN : MODULES) {
  const file = path.join(HERE, { A: 'queries/a', B: 'queries/b', 'B rc': 'rc/queries', unseen: '../../src' }[option], name + '.ts'), sqlText = option === 'A' || option === 'unseen', original = fs.readFileSync(file, 'utf8').replace(/^\/\/ @ts-nocheck.*\n/, ''); let text = original, version = 0;
  const service = ts.createLanguageService({ getScriptFileNames: () => [file], getScriptVersion: f => (path.resolve(f) === file ? String(version) : '0'), getScriptSnapshot: f => (path.resolve(f) === file ? ts.ScriptSnapshot.fromString(text) : fs.existsSync(f) ? ts.ScriptSnapshot.fromString(fs.readFileSync(f, 'utf8')) : undefined), getCurrentDirectory: () => path.dirname(file), getCompilationSettings: () => OPTIONS, getDefaultLibFileName: o => ts.getDefaultLibFilePath(o), fileExists: ts.sys.fileExists, readFile: ts.sys.readFile, directoryExists: ts.sys.directoryExists, getDirectories: ts.sys.getDirectories });
  const compile = () => service.getSyntacticDiagnostics(file).length + service.getSemanticDiagnostics(file).length, sql = async () => (sqlText ? new Set((await checkSources(service.getProgram(), [file], pg, { translate: option === 'unseen' ? queryToPg : undefined })).problems.map(p => p.message)) : new Set());
  if (compile()) throw new Error(`${option} ${name} does not compile unchanged`); const known = await sql(); if (known.size) throw new Error([...known].join());
  const list = mistakes(service.getProgram().getSourceFile(file), service.getProgram().getTypeChecker(), sqlText ? 'A' : 'B').filter((_, i) => i % EVERY === 0);
  for (const m of list) { text = original.slice(0, m.start) + m.text + original.slice(m.end); version++; const compiler = compile() > 0; results.push({ option, module: name, kind: m.kind, line: original.slice(0, m.start).split('\n').length, change: `${original.slice(m.start, m.end).replace(/\s+/g, ' ').slice(0, 70)} -> ${m.text.replace(/\s+/g, ' ').slice(0, 70)}`, compiler, checker: sqlText ? (await sql()).size > 0 : null }); }
  console.log(option, name, list.length); service.dispose();
}
pg.close(); await db.close();
const table = {}; for (const r of results) { const t = (table[r.kind] ??= {}), k = r.option; if (k === 'unseen') { (t['unseen + checker'] ??= [0, 0])[1]++; t['unseen + checker'][0] += r.compiler || r.checker; continue; } (t[k] ??= [0, 0])[1]++; t[k][0] += r.compiler; if (k === 'A') { (t['A + checker'] ??= [0, 0])[1]++; t['A + checker'][0] += r.compiler || r.checker; } }
const MAIN = k => !/swapped|missing \(cannot/.test(k), total = {}; for (const [k, t] of Object.entries(table)) if (MAIN(k)) for (const [o, [a, b]] of Object.entries(t)) { (total[o] ??= [0, 0])[0] += a; total[o][1] += b; }
const show = t => Object.fromEntries(['A', 'A + checker', 'B', 'B rc', 'unseen + checker'].map(o => [o, t[o] ? `${t[o][0]} of ${t[o][1]} (${Math.round(100 * t[o][0] / t[o][1])}%)` : '—']));
const lines = Object.fromEntries([...Object.entries(table).filter(([k]) => MAIN(k)), ['TOGETHER', total], ...Object.entries(table).filter(([k]) => !MAIN(k))].map(([k, t]) => [k, show(t)])); console.table(lines);
save('mistakes.json', { table: lines, missed: results.filter(r => !r.compiler && !r.checker), mistakes: results });
