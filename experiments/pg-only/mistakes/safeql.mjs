// @ts-safeql/eslint-plugin 6.1.0, the other maintained tool: does it notice the kinds of mistakes of experiment 5, and which ways of writing SQL can it read?
import fs from 'node:fs'; import path from 'node:path'; import { spawnSync } from 'node:child_process'; import { HERE, nativeDb, check, results, save } from '../lib/lab.mjs';
const db = await nativeDb('pg16'), dir = path.join(HERE, 'safeql'), src = path.join(dir, 'src'), url = `${db.url}?options=${encodeURIComponent('-c search_path=' + db.schema)}`;
const HEAD = 'declare function sql<T>(text: TemplateStringsArray, ...values: unknown[]): Promise<T>;\ndeclare const db: { get<T>(text: string, ...args: unknown[]): Promise<T> };\ndeclare const id: string, n: number, maybe: string | null;\n';
const lint = (code, ext = 'ts') => { fs.rmSync(src, { recursive: true, force: true }); fs.mkdirSync(src); fs.writeFileSync(path.join(src, 'a.' + ext), (ext === 'ts' ? HEAD : 'const sql = (..._) => {}, db = { get(..._) {} };\n') + code); const r = spawnSync(path.join(dir, 'node_modules/.bin/eslint'), ['--format', 'json', 'src'], { cwd: dir, encoding: 'utf8', env: { ...process.env, SAFEQL_URL: url } }); let m; try { m = JSON.parse(r.stdout)[0].messages; } catch { throw new Error((r.stdout + r.stderr).slice(0, 400)); } return m.map(x => x.message.replace(/\s+/g, ' ')); };
const reports = async (name, code, ext) => check(ext === 'js' ? '.js' : '.ts', name, () => { const m = lint(code, ext); if (!m.length) throw new Error('nothing reported'); return m[0].slice(0, 160); });
const accepts = async (name, code) => check('.ts', name, () => { const m = lint(code); if (m.length) throw new Error(m[0].slice(0, 260)); });
await accepts('a correct query is accepted', 'export const a = sql<{ id: string; retired_at: string | null }[]>`SELECT id, retired_at FROM project_templates WHERE id = ${id}`;');
await reports('misspelled column', 'export const a = sql<{ id: string }[]>`SELECT id, nane FROM project_templates WHERE id = ${id}`;');
await reports('value of the wrong type', 'export const a = sql<{ id: string }[]>`SELECT id FROM project_templates WHERE id = ${n}`;');
await reports('LEFT JOIN: row type says the column cannot be null', "export const a = sql<{ id: string; platform: string }[]>`SELECT w.id, s.value AS platform FROM workspaces w LEFT JOIN app_settings s ON s.key = 'x'`;");
await reports('row type without a selected column / with one that is not selected', 'export const a = sql<{ id: string; name: string }[]>`SELECT id FROM project_templates`;');
await reports('INSERT that leaves out a required column', 'export const a = sql`INSERT INTO app_settings (key) VALUES (${id})`;');
await reports('NULL into a NOT NULL column', 'export const a = sql`INSERT INTO app_settings (key, value) VALUES (${id}, ${maybe})`;');
await accepts('condition from a constant with a literal type is accepted (${ACTIVE})', 'const ACTIVE = "retired_at IS NULL" as const;\nexport const a = sql<{ id: string }[]>`SELECT id FROM project_templates WHERE ${ACTIVE}`;');
await accepts('nested sql fragment is accepted', 'const active = sql`retired_at IS NULL`;\nexport const a = sql<{ id: string }[]>`SELECT id FROM project_templates WHERE ${active}`;');
await reports("mistake inside today's db.get(\"… $1\", value) is reported", 'export const a = db.get<{ id: string }>("SELECT id, nane FROM project_templates WHERE id = $1", id);');
await reports('misspelled column in a .js file', 'export const a = sql`SELECT id, nane FROM project_templates`;', 'js');
await db.close(); fs.rmSync(src, { recursive: true, force: true }); save('safeql.json', results);
