// What a database actually contains, in a form two databases can be compared by.
const norm = s => String(s ?? '').replace(/["`]/g, '').replace(/\s+/g, ' ').replace(/\s*([(),])\s*/g, '$1').trim();

/** all(sql) → rows. SQLite and D1. */
export async function sqliteFingerprint(all) {
  const out = {};
  const master = await all("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE '__drizzle%' AND name NOT LIKE 'kysely_%'");
  for (const o of master.filter(o => o.type === 'table')) {
    for (const c of await all(`PRAGMA table_xinfo("${o.name}")`)) {
      const nocase = new RegExp(`[\\s(,"\`]${c.name}["\`]?\\s+TEXT[^,]*COLLATE\\s+NOCASE`, 'i').test(o.sql.replace(/--[^\n]*/g, ''));
      out[`column ${o.name}.${c.name}`] = [c.type.replace(/\s*COLLATE.*/i, '').toUpperCase().replace('BIGINT', 'INTEGER') /* same affinity */, c.notnull || c.pk ? 'NOT NULL' : '', c.dflt_value ?? '', c.pk ? 'PK' + c.pk : '', nocase ? 'NOCASE' : ''].join('|');
    }
    if (/AUTOINCREMENT/i.test(o.sql)) out[`autoincrement ${o.name}`] = 'yes';
    for (const [, body] of o.sql.replace(/--[^\n]*/g, '').matchAll(/CHECK\s*\((.*?\))\s*\)/gi)) out[`check ${o.name} ${norm(body)}`] = 'yes';
    for (const f of await all(`PRAGMA foreign_key_list("${o.name}")`)) out[`fk ${o.name}.${f.from}`] = `${f.table}.${f.to} ${f.on_delete}`;
    for (const i of await all(`PRAGMA index_list("${o.name}")`)) if (i.origin === 'u') {
      const cols = (await all(`PRAGMA index_info("${i.name}")`)).map(c => c.name).join(',');
      out[`unique ${o.name}(${cols})`] = 'yes';
    } else if (i.origin === 'c') {
      const cols = (await all(`PRAGMA index_xinfo("${i.name}")`)).filter(c => c.key).map(c => `${c.name ?? 'expr'}${c.desc ? ' DESC' : ''} ${c.coll}`).join(',');
      const where = /\bWHERE\b([\s\S]*)$/i.exec(master.find(m => m.name === i.name)?.sql || '')?.[1];
      out[/^\w+_unique$/.test(i.name) && i.unique ? `unique ${o.name}(${cols.replace(/ BINARY| NOCASE/g, '')})` : `index ${i.name}`] = /^\w+_unique$/.test(i.name) && i.unique ? 'yes' : `${i.unique ? 'UNIQUE ' : ''}${cols}${where ? ' WHERE ' + norm(where) : ''}`;
    }
  }
  for (const o of master.filter(o => o.type === 'trigger')) out[`trigger ${o.name}`] = 'yes';
  for (const o of master.filter(o => o.type === 'view')) out[`view ${o.name}`] = 'yes';
  return out;
}

/** query(sql) → rows. PostgreSQL, current schema only. */
export async function pgFingerprint(all) {
  const out = {};
  const skip = t => /^(__drizzle|kysely_)/.test(t);
  for (const c of await all('SELECT * FROM information_schema.columns WHERE table_schema = current_schema()')) if (!skip(c.table_name)) {
    out[`column ${c.table_name}.${c.column_name}`] = [c.data_type, c.is_nullable === 'NO' ? 'NOT NULL' : '', String(c.column_default ?? '').replace(/::[a-z ]+/g, ''), c.is_identity === 'YES' ? 'IDENTITY ' + c.identity_generation : '', c.collation_name || ''].join('|');
  }
  for (const c of await all("SELECT c.conname, c.contype, t.relname, pg_get_constraintdef(c.oid) AS def FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid WHERE c.connamespace = current_schema()::regnamespace AND c.contype <> 'n'"))
    if (!skip(c.relname)) out[`constraint ${c.relname} ${norm(c.def).replace(/\bFOREIGN KEY\((\w+)\) REFERENCES [\w.]*?(\w+)\(/, 'FOREIGN KEY($1) REFERENCES $2(')}`] = 'yes';
  for (const i of await all("SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname LIKE 'idx_%'")) out[`index ${i.indexname}`] = norm(i.indexdef.replace(/ ON \S+ /, ' ON t '));
  for (const t of await all('SELECT tgname FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid WHERE NOT tgisinternal AND c.relnamespace = current_schema()::regnamespace')) out[`trigger ${t.tgname}`] = 'yes';
  for (const f of await all('SELECT proname FROM pg_proc WHERE pronamespace = current_schema()::regnamespace')) out[`function ${f.proname}`] = 'yes';
  for (const v of await all('SELECT viewname FROM pg_views WHERE schemaname = current_schema()')) out[`view ${v.viewname}`] = 'yes';
  return out;
}

export function diff(want, got) {
  const missing = Object.keys(want).filter(k => !(k in got)), extra = Object.keys(got).filter(k => !(k in want));
  const changed = Object.keys(want).filter(k => k in got && got[k] !== want[k]).map(k => `${k}: ${want[k]} -> ${got[k]}`);
  return { missing, extra, changed };
}
export const summary = d => Object.fromEntries(Object.entries(d).map(([k, list]) => {
  const kinds = {}; for (const item of list) { const kind = item.split(' ')[0]; kinds[kind] = (kinds[kind] || 0) + 1; }
  return [k, kinds];
}));
