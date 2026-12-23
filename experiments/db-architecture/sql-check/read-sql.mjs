// Just enough SQL reading for check-sql.mjs: which column does each ? belong to, what does each SELECT item come from, what does an INSERT list.
// The text has already been prepared by SQLite, so names and syntax are right; anything unclear is left out instead of guessed.
const TOKEN = /'(?:[^']|'')*'|"[^"]*"|--[^\n]*|[A-Za-z_][\w]*|\d+(?:\.\d+)?|<=|>=|<>|!=|\|\||\S/g;
const WORDS = new Set('ON WHERE SET ORDER GROUP LEFT INNER JOIN CROSS LIMIT VALUES SELECT UNION AND OR AS HAVING USING NOT EXISTS DEFAULT RETURNING DO'.split(' '));
const isName = t => t !== undefined && /^[A-Za-z_"]/.test(t), plain = t => t.replace(/"/g, ''), upper = t => t?.toUpperCase();

export function readSql(text, tables) {
  const t = (text.match(TOKEN) ?? []).filter(x => !x.startsWith('--')), aliases = new Map(), outer = new Set(), inner = new Set(), outerTables = new Set();
  t.forEach((word, i) => { // FROM x [AS] a, LEFT JOIN x a, UPDATE x, INTO x
    const w = upper(word); if (!['FROM', 'JOIN', 'UPDATE', 'INTO'].includes(w) || !tables.has(plain(t[i + 1] ?? ''))) return;
    const table = plain(t[i + 1]), next = upper(t[i + 2]) === 'AS' ? t[i + 3] : t[i + 2], alias = isName(next) && !WORDS.has(upper(next)) ? plain(next) : table, left = w === 'JOIN' && upper(t[i - 1]) === 'LEFT';
    aliases.set(alias, aliases.has(alias) && aliases.get(alias) !== table ? null : table); (left ? outer : inner).add(alias); if (left) outerTables.add(table); });
  for (const alias of inner) outerTables.delete(aliases.get(alias));
  const columnOf = (name, qualifier) => {
    const from = qualifier === 'excluded' ? [...new Set(aliases.values())] : qualifier ? [aliases.get(qualifier)] : [...new Set(aliases.values())], found = from.map(table => tables.get(table)?.get(name)).filter(Boolean);
    return found.length && found.every(c => c.type === found[0].type) ? { ...found[0], nullable: found.some(c => c.nullable), name } : null; };
  /** The column that ends at token i, or starts there with step 1 */
  const nameAt = (i, step) => { if (step < 0) return isName(t[i]) && t[i - 1] === '.' ? columnOf(plain(t[i]), plain(t[i - 2])) : isName(t[i]) && !WORDS.has(upper(t[i])) ? columnOf(plain(t[i])) : null; return isName(t[i]) && t[i + 1] === '.' ? columnOf(plain(t[i + 2]), plain(t[i])) : isName(t[i]) && t[i + 1] !== '(' && !WORDS.has(upper(t[i])) ? columnOf(plain(t[i])) : null; };
  const group = i => { const parts = [[]]; let depth = 0; for (; i < t.length; i++) { if (t[i] === '(') { if (depth++) parts.at(-1).push(i); } else if (t[i] === ')') { if (!--depth) return { parts, end: i }; parts.at(-1).push(i); } else if (t[i] === ',' && depth === 1) parts.push([]); else parts.at(-1).push(i); } return { parts, end: i }; };

  const written = new Map(), inserts = [];
  t.forEach((word, i) => { if (upper(word) !== 'INTO' || t[i + 2] !== '(') return; const table = plain(t[i + 1]), list = group(i + 2), columns = list.parts.map(p => plain(t[p[0]] ?? '')); inserts.push({ table, columns });
    if (upper(t[list.end + 1]) === 'VALUES') for (let at = list.end + 2; t[at] === '('; ) { const tuple = group(at); tuple.parts.forEach((p, k) => { if (p.length === 1 && t[p[0]] === '?') { const c = tables.get(table)?.get(columns[k]); if (c) written.set(p[0], { ...c, name: columns[k], write: true }); } }); at = t[tuple.end + 1] === ',' ? tuple.end + 2 : -1; if (at < 0) break; } });

  const params = []; let set = false, depth = 0; const COMPARE = new Set(['=', '<>', '!=', '<', '>', '<=', '>=']);
  t.forEach((word, i) => { const w = upper(word); if (word === '(') depth++; if (word === ')') depth--; if (w === 'SET' && depth === 0) set = true; if (['WHERE', 'FROM', 'RETURNING'].includes(w) && depth === 0) set = false; if (word !== '?') return;
    const after = t[i + 1], alone = !after || after === ')' || after === ',' || (isName(after) && WORDS.has(upper(after))) || ['END', 'THEN'].includes(upper(after)); let column = written.get(i) ?? null;
    if (!column && t[i - 1] === '=' && set && depth === 0 && alone && [',', 'SET'].includes(upper(t[i - 3]))) { column = nameAt(i - 2, -1); if (column) column.write = true; }
    else if (!column && COMPARE.has(t[i - 1]) && alone) column = t[i - 2] === ')' ? null : [undefined, '(', ',', 'WHERE', 'AND', 'OR', 'ON', 'NOT', 'WHEN', 'SET', 'BY'].includes(upper(t[i - (t[i - 3] === '.' ? 5 : 3)])) ? nameAt(i - 2, -1) : null;
    else if (!column && COMPARE.has(after) && ['(', 'WHERE', 'AND', 'OR', 'ON', 'WHEN'].includes(upper(t[i - 1]))) column = nameAt(i + 2, 1);
    params.push(column); });

  let items = null; // SELECT a, b.c AS d FROM: one entry per result column
  if (upper(t[0]) === 'SELECT') { let i = upper(t[1]) === 'DISTINCT' ? 2 : 1, deep = 0; items = [[]]; for (; i < t.length && !(deep === 0 && upper(t[i]) === 'FROM'); i++) { if (t[i] === '(') deep++; if (t[i] === ')') deep--; if (t[i] === ',' && deep === 0) items.push([]); else items.at(-1).push(t[i]); }
    const grouped = t.some(x => upper(x) === 'GROUP'); items = items.some(x => x.includes('*') && upper(x[0]) !== 'COUNT') ? null : items.map(x => ({ outer: x[1] === '.' && isName(x[0]) && outer.has(plain(x[0])) && !inner.has(plain(x[0])), count: upper(x[0]) === 'COUNT', emptyIsNull: !grouped && /^(MAX|MIN|SUM|AVG)$/.test(upper(x[0]) ?? '') && x[1] === '(' && closes(x) })); }
  return { params, inserts, items, outerTables };
}
/** MAX(...) or MAX(...) AS name, nothing after it */
const closes = x => { let depth = 0; for (let i = 1; i < x.length; i++) { if (x[i] === '(') depth++; if (x[i] === ')' && !--depth) return i === x.length - 1 || upper(x[i + 1]) === 'AS'; } return false; };
