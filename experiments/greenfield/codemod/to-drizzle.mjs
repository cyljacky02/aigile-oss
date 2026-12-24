// PostgreSQL syntax tree → Drizzle source code (0.45). Uses the builder wherever it has a method; otherwise the smallest possible sql`…` fragment.
// convert(sql, { param, columnTypes, tables }) → { code, setup, kind: 'builder' | 'fragments' | 'raw', fragments, assertions, imports }
import { parseSync, deparseSync, loadModule } from 'pgsql-parser';
await loadModule();

const str = s => JSON.stringify(s);
const key = s => (/^[A-Za-z_$][\w$]*$/.test(s) ? s : str(s));
const kindOf = n => Object.keys(n)[0];
export class Unsupported extends Error {}
const OPS = { '=': 'eq', '<>': 'ne', '!=': 'ne', '<': 'lt', '<=': 'lte', '>': 'gt', '>=': 'gte' };
const AGG = { count: 'count', max: 'max', min: 'min' }; // sum() and avg() return text in Drizzle, so they need sql<number>

export function convert(text, { param, types = [], columns = [], tables, layoutSql }) {
  const stmt = parseSync(text).stmts[0].stmt;
  const use = new Set(), setup = [], stats = { fragments: 0, assertions: 0 };
  const f = name => (use.add(name), name);
  const table = name => { if (!tables[name]) throw new Unsupported(`relation ${name}`); use.add('t:' + name); return name; };
  // a table that occurs more than once needs an alias in Drizzle, otherwise its own name is enough
  const seen = {}; JSON.stringify(stmt, (k, v) => { if (k === 'RangeVar' || k === 'relation') { const r = v.relname; if (r) seen[r] = (seen[r] ?? 0) + 1; } return v; });
  const ctes = new Map();
  let n = 0;

  /** scope: [{ name (as written in SQL), code, columns }] innermost first */
  function relation(node, scope) {
    const kind = kindOf(node), v = node[kind];
    if (kind === 'RangeVar') {
      const as = v.alias?.aliasname, cte = ctes.get(v.relname);
      if (cte) { scope.push({ name: as ?? v.relname, code: cte.code, columns: cte.columns, cte: true }); return cte.code; }
      const t = table(v.relname); let code = t;
      if (as && as !== t && seen[t] > 1) { code = as in tables ? as + '_' : as; if (!setup.some(s => s.startsWith(`const ${code} =`))) setup.push(`const ${code} = ${f('alias')}(${t}, ${str(as)});`); }
      scope.push({ name: as ?? t, code, columns: tables[t] }); return code;
    }
    if (kind === 'RangeSubselect') { const q = select(v.subquery, []); const code = v.alias.aliasname in tables ? v.alias.aliasname + '_' : v.alias.aliasname; setup.push(`const ${code} = ${q.code}.as(${str(v.alias.aliasname)});`); scope.push({ name: v.alias.aliasname, code, columns: q.columns }); return code; }
    throw new Unsupported(kind);
  }
  function column(ref, scope) {
    const parts = ref.fields.map(x => x.String?.sval);
    if (parts.length === 2) { const s = scope.find(x => x.name === parts[0]); if (!s || !s.columns.includes(parts[1])) throw new Unsupported(`column ${parts.join('.')}`); return `${s.code}.${parts[1]}`; }
    const s = scope.find(x => x.columns.includes(parts[0])); if (!s) throw new Unsupported(`column ${parts[0]}`); return `${s.code}.${parts[0]}`;
  }
  const constant = c => (c.isnull ? 'null' : c.sval ? str(c.sval.sval ?? '') : c.ival ? String(c.ival.ival ?? 0) : c.fval ? c.fval.fval : c.boolval ? String(!!c.boolval.boolval) : (() => { throw new Unsupported('constant'); })());
  /** a value for eq(…, value), values({…}) and set({…}): parameter, constant, column, or a fragment */
  function value(node, scope, type) {
    const kind = kindOf(node), v = node[kind];
    if (kind === 'ParamRef') return param(v.number);
    if (kind === 'A_Const') return constant(v);
    if (kind === 'ColumnRef') return column(v, scope);
    if (kind === 'TypeCast' && kindOf(v.arg) === 'ParamRef') return param(v.arg.ParamRef.number);
    return fragment(node, scope, type);
  }
  /** the parts of an expression that Drizzle knows are written with it, everything else stays SQL */
  function fragment(node, scope, type, top = true) {
    const kind = kindOf(node), v = node[kind];
    if (kind === 'FuncCall' && !v.agg_distinct && !v.agg_filter && !v.over) { const name = v.funcname.at(-1).String.sval, fn = AGG[name]; if (fn === 'count' && v.agg_star) return `${f('count')}()`; if (fn && v.args?.length === 1 && kindOf(v.args[0]) === 'ColumnRef') return `${f(fn)}(${column(v.args[0].ColumnRef, scope)})`; }
    stats.fragments++; if (type) stats.assertions++;
    const holes = [];
    const hole = code => { holes.push(code); return { ColumnRef: { fields: [{ String: { sval: `__h${holes.length - 1}__` } }] } }; };
    const walk = x => {
      if (Array.isArray(x)) return x.map(walk);
      if (!x || typeof x !== 'object') return x;
      if (x.ColumnRef) return x.ColumnRef.fields.some(p => p.A_Star) ? x : hole(column(x.ColumnRef, scope));
      if (x.ParamRef) return hole(param(x.ParamRef.number, true));
      if (x.SubLink && x.SubLink.subselect) { const s = x.SubLink; const q = select(s.subselect, scope); const inner = hole(q.code); return s.subLinkType === 'EXISTS_SUBLINK' ? { FuncCall: { funcname: [{ String: { sval: 'exists' } }], args: [inner], funcformat: 'COERCE_EXPLICIT_CALL' } } : s.subLinkType === 'EXPR_SUBLINK' ? { FuncCall: { funcname: [{ String: { sval: '__paren__' } }], args: [inner], funcformat: 'COERCE_EXPLICIT_CALL' } } : (() => { throw new Unsupported(s.subLinkType); })(); }
      return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, walk(y)]));
    };
    const tree = { SelectStmt: { targetList: [{ ResTarget: { val: walk(node) } }], limitOption: 'LIMIT_OPTION_DEFAULT', op: 'SETOP_NONE' } };
    const out = deparseSync([tree]).replace(/^SELECT\s+/, '').replace(/;$/, '').replace(/\s+/g, ' ').replace(/"?__paren__"?\(/g, '(').replace(/"exists"\(/g, 'exists (').replace(/`/g, '\\`').replace(/\\(?!`)/g, '\\\\').replace(/"?__h(\d+)__"?/g, (_, i) => '${' + holes[i] + '}');
    f('sql'); return `sql${type ? `<${type}>` : ''}\`${out}\``;
  }
  function condition(node, scope) {
    const kind = kindOf(node), v = node[kind];
    if (kind === 'BoolExpr') { const op = { AND_EXPR: 'and', OR_EXPR: 'or', NOT_EXPR: 'not' }[v.boolop];
      if (op === 'not' && v.args[0].SubLink?.subLinkType === 'EXISTS_SUBLINK') return `${f('notExists')}(${select(v.args[0].SubLink.subselect, scope).code})`;
      return `${f(op)}(${v.args.map(a => condition(a, scope)).join(', ')})`; }
    if (kind === 'NullTest') return `${f(v.nulltesttype === 'IS_NULL' ? 'isNull' : 'isNotNull')}(${value(v.arg, scope)})`;
    if (kind === 'SubLink' && v.subLinkType === 'EXISTS_SUBLINK') return `${f('exists')}(${select(v.subselect, scope).code})`;
    if (kind === 'SubLink' && v.subLinkType === 'ANY_SUBLINK' && !v.operName) return `${f('inArray')}(${value(v.testexpr, scope)}, ${select(v.subselect, scope).code})`;
    if (kind === 'A_Expr') {
      const op = v.name[0].String.sval, L = v.lexpr, R = v.rexpr;
      if (v.kind === 'AEXPR_OP' && OPS[op] && L) {
        if (kindOf(L) === 'ParamRef' || kindOf(L) === 'A_Const') { const flip = { '=': '=', '<>': '<>', '<': '>', '<=': '>=', '>': '<', '>=': '<=' }[op]; if (kindOf(R) === 'ColumnRef') return `${f(OPS[flip])}(${value(R, scope)}, ${value(L, scope)})`; }
        return `${f(OPS[op])}(${value(L, scope)}, ${value(R, scope)})`;
      }
      if (v.kind === 'AEXPR_OP_ANY' && op === '=' && ['ParamRef'].includes(kindOf(R))) return `${f('inArray')}(${value(L, scope)}, ${param(R.ParamRef.number)})`;
      if (v.kind === 'AEXPR_OP_ALL' && op === '<>' && kindOf(R) === 'ParamRef') return `${f('notInArray')}(${value(L, scope)}, ${param(R.ParamRef.number)})`;
      if (v.kind === 'AEXPR_IN') return `${f(op === '=' ? 'inArray' : 'notInArray')}(${value(L, scope)}, [${R.List.items.map(i => value(i, scope)).join(', ')}])`;
      if (['AEXPR_LIKE', 'AEXPR_ILIKE'].includes(v.kind) && ['A_Const', 'ParamRef'].includes(kindOf(R))) { const base = v.kind === 'AEXPR_LIKE' ? 'like' : 'ilike'; return `${f(op.startsWith('!') ? 'not' + base[0].toUpperCase() + base.slice(1) : base)}(${value(L, scope)}, ${value(R, scope)})`; }
      if (v.kind === 'AEXPR_BETWEEN') { const [a, b] = R.List.items; return `${f('between')}(${value(L, scope)}, ${value(a, scope)}, ${value(b, scope)})`; }
    }
    return fragment(node, scope);
  }
  const TS = { 16: 'number', 17: 'Uint8Array', 20: 'number', 23: 'number', 25: 'string', 1700: 'number', 114: 'string' };
  /** { a: t.a, n: sql<number>`…` } or '' when it is SELECT * FROM one table */
  function fields(list, scope, top) {
    const names = [], out = [];
    let i = 0;
    for (const { ResTarget: { name, val } } of list) {
      const ref = val.ColumnRef, star = ref?.fields.at(-1).A_Star;
      if (star) {
        const s = ref.fields.length === 2 ? scope.find(x => x.name === ref.fields[0].String.sval) : scope[0];
        if (!s) throw new Unsupported('star');
        names.push(...s.columns); if (list.length === 1 && scope.filter(x => x.own).length === 1) return { code: '', columns: s.columns };
        out.push(`...${f('getTableColumns')}(${s.code})`); i += s.columns.length; continue;
      }
      const as = name ?? ref?.fields.at(-1).String.sval ?? val.FuncCall?.funcname.at(-1).String.sval ?? (val.CoalesceExpr ? 'coalesce' : val.A_Const ? 'one' : `column${i}`);
      const type = top ? TS[columns[i]?.type] ?? 'unknown' : TS[columns[i]?.type] ?? 'string';
      let c;
      if (ref) c = column(ref, scope);
      else if (val.ParamRef || val.A_Const || (val.TypeCast && kindOf(val.TypeCast.arg) === 'ParamRef')) { stats.fragments++; stats.assertions++; f('sql'); const inner = val.A_Const ? deparseSync([{ SelectStmt: { targetList: [{ ResTarget: { val } }], limitOption: 'LIMIT_OPTION_DEFAULT', op: 'SETOP_NONE' } }]).replace(/^SELECT\s+/, '').replace(/;$/, '') : '${' + param((val.ParamRef ?? val.TypeCast.arg.ParamRef).number, true) + '}' + (val.TypeCast ? '::' + val.TypeCast.typeName.names.at(-1).String.sval : ''); c = `sql<${val.A_Const?.ival ? 'number' : type}>\`${inner}\``; }
      else c = fragment(val, scope, type);
      if (!top || !ref) { /* a computed column of a subquery needs a name */ if (!ref && !top) c += c.startsWith('sql') || /^(count|max|min)\(/.test(c) ? `.as(${str(as)})` : ''; }
      names.push(as); out.push(`${key(as)}: ${c}` .replace(/^(\w+): \1$/, '$1')); i++;
    }
    return { code: `{ ${out.join(', ')} }`, columns: names };
  }
  function from(node, scope, joins) {
    if (node.JoinExpr) {
      const j = node.JoinExpr; from(j.larg, scope, joins);
      const before = scope.length, code = relation(j.rarg, scope); scope[before].own = true;
      const m = { JOIN_INNER: 'innerJoin', JOIN_LEFT: 'leftJoin', JOIN_FULL: 'fullJoin', JOIN_RIGHT: 'rightJoin' }[j.jointype];
      if (!j.quals) { if (j.jointype !== 'JOIN_INNER') throw new Unsupported('join'); joins.push(`.crossJoin(${code})`); } else joins.push(`.${m}(${code}, ${condition(j.quals, scope)})`);
      return;
    }
    const before = scope.length, code = relation(node, scope); scope[before].own = true;
    joins.push(joins.length ? `.crossJoin(${code})` : `.from(${code})`);
  }
  function select(node, outer, top = false, withs = '') {
    const s = node.SelectStmt; if (!s) throw new Unsupported(kindOf(node));
    if (s.withClause) withs = withClause(s.withClause);
    if (s.op && s.op !== 'SETOP_NONE') { const l = select({ SelectStmt: s.larg }, outer, top), r = select({ SelectStmt: s.rarg }, outer, top); const m = { SETOP_UNION: 'union', SETOP_INTERSECT: 'intersect', SETOP_EXCEPT: 'except' }[s.op] + (s.all ? 'All' : ''); return { code: `${l.code}.${m}(${r.code})${tail(s, [{ name: '', code: '', columns: [] }])}`, columns: l.columns }; }
    if (s.valuesLists) throw new Unsupported('VALUES');
    if (!s.fromClause) throw new Unsupported('SELECT without FROM');
    if (s.windowClause) throw new Unsupported('WINDOW');
    const scope = [], joins = []; for (const x of s.fromClause) from(x, scope, joins);
    const all = [...scope, ...outer.map(o => ({ ...o, own: false }))];
    const fl = fields(s.targetList, all, top);
    const distinct = s.distinctClause ? (kindOf(s.distinctClause[0] ?? {}) && Object.keys(s.distinctClause[0]).length ? `selectDistinctOn([${s.distinctClause.map(d => value(d, all)).join(', ')}], ${fl.code})` : `selectDistinct(${fl.code})`) : `select(${fl.code})`;
    const code = `db${withs}.${distinct}${joins.join('')}${s.whereClause ? `.where(${condition(s.whereClause, all)})` : ''}${s.groupClause ? `.groupBy(${s.groupClause.map(g => value(g, all)).join(', ')})` : ''}${s.havingClause ? `.having(${condition(s.havingClause, all)})` : ''}${tail(s, all, s.targetList)}`;
    return { code, columns: fl.columns };
  }
  function tail(s, scope, targets = []) {
    let out = '';
    if (s.sortClause) out += `.orderBy(${s.sortClause.map(({ SortBy: b }) => {
      const alias = b.node.ColumnRef?.fields.length === 1 && targets.find(t => t.ResTarget.name === b.node.ColumnRef.fields[0].String.sval && !t.ResTarget.val.ColumnRef);
      const c = alias ? fragment(alias.ResTarget.val, scope) : value(b.node, scope);
      if (b.sortby_nulls && b.sortby_nulls !== 'SORTBY_NULLS_DEFAULT') { stats.fragments++; f('sql'); return `sql\`\${${c}}${b.sortby_dir === 'SORTBY_DESC' ? ' desc' : ''} nulls ${b.sortby_nulls === 'SORTBY_NULLS_LAST' ? 'last' : 'first'}\``; }
      return b.sortby_dir === 'SORTBY_DESC' ? `${f('desc')}(${c})` : c; }).join(', ')})`;
    if (s.limitCount) out += `.limit(${value(s.limitCount, scope)})`;
    if (s.limitOffset) out += `.offset(${value(s.limitOffset, scope)})`;
    if (s.lockingClause) { const l = s.lockingClause[0].LockingClause; out += `.for(${str({ LCS_FORUPDATE: 'update', LCS_FORSHARE: 'share', LCS_FORNOKEYUPDATE: 'no key update', LCS_FORKEYSHARE: 'key share' }[l.strength])}${l.waitPolicy === 'LockWaitSkip' ? ', { skipLocked: true }' : ''})`; }
    return out;
  }
  function withClause(w) {
    if (w.recursive) throw new Unsupported('WITH RECURSIVE');
    const names = [];
    for (const { CommonTableExpr: c } of w.ctes) { if (!c.ctequery.SelectStmt || c.aliascolnames) throw new Unsupported('CTE'); const q = select(c.ctequery, []); const code = c.ctename in tables ? c.ctename + '_' : c.ctename; setup.push(`const ${code} = db.$with(${str(c.ctename)}).as(${q.code});`); ctes.set(c.ctename, { code, columns: q.columns }); names.push(code); }
    return `.with(${names.join(', ')})`;
  }
  const setOf = (list, scope) => `{ ${list.map(({ ResTarget: r }) => { if (!r.val || r.val.MultiAssignRef) throw new Unsupported('SET (a, b) ='); return `${r.name}: ${value(r.val, scope)}`; }).join(', ')} }`.replace(/(\w+): \1(?=,| \}$)/g, '$1');
  const returning = (v, scope) => (v.returningClause ?? v.returningList ? `.returning(${fields(v.returningClause?.exprs ?? v.returningList, scope, true).code})` : '');

  function build() {
    if (stmt.SelectStmt) return select(stmt, [], true).code;
    const kind = kindOf(stmt), v = stmt[kind], w = v.withClause ? withClause(v.withClause) : '', t = table(v.relation.relname);
    const own = { name: v.relation.alias?.aliasname ?? t, code: t, columns: tables[t], own: true }, scope = [own];
    if (kind === 'DeleteStmt') { if (v.usingClause) throw new Unsupported('DELETE USING'); return `db${w}.delete(${t})${v.whereClause ? `.where(${condition(v.whereClause, scope)})` : ''}${returning(v, scope)}`; }
    if (kind === 'UpdateStmt') { const joins = []; for (const x of v.fromClause ?? []) from(x, scope, joins); return `db${w}.update(${t}).set(${setOf(v.targetList, scope)})${joins.join('')}${v.whereClause ? `.where(${condition(v.whereClause, scope)})` : ''}${returning(v, scope)}`; }
    if (kind === 'InsertStmt') {
      const cols = v.cols?.map(c => c.ResTarget.name), s = v.selectStmt?.SelectStmt; let body;
      if (!cols || !s) throw new Unsupported('INSERT without columns');
      if (s.valuesLists) { const rows = s.valuesLists.map(r => `{ ${r.List.items.map((x, i) => { const c = value(x, scope); return c === cols[i] ? c : `${cols[i]}: ${c}`; }).join(', ')} }`); body = `.values(${rows.length > 1 ? `[${rows.join(', ')}]` : rows[0]})`; }
      else if (!s.fromClause && !(s.op && s.op !== 'SETOP_NONE')) throw new Unsupported('INSERT … SELECT without FROM (conditional insert)');
      else throw new Unsupported('INSERT … SELECT of some columns');
      let conflict = ''; const c = v.onConflictClause;
      if (c) { const on = c.infer?.indexElems?.map(e => `${t}.${e.IndexElem.name}`), target = on && (on.length > 1 ? `[${on.join(', ')}]` : on[0]);
        if (c.infer?.whereClause) throw new Unsupported('partial index as conflict target');
        if (c.action === 'ONCONFLICT_NOTHING') conflict = `.onConflictDoNothing(${target ? `{ target: ${target} }` : ''})`;
        else { const ex = { name: 'excluded', code: 'excluded', columns: tables[t] }; const set = c.targetList.map(({ ResTarget: r }) => `${r.name}: ${conflictValue(r.val, [own, ex])}`).join(', '); conflict = `.onConflictDoUpdate({ target: ${target}, set: { ${set} }${c.whereClause ? `, setWhere: ${condition2(c.whereClause, [own, ex])}` : ''} })`; } }
      return `db${w}.insert(${t})${body}${conflict}${returning(v, scope)}`;
    }
    throw new Unsupported(kind);
  }
  // excluded.x has no object in Drizzle: sql`excluded.x`
  const conflictValue = (node, scope) => (node.ColumnRef?.fields[0].String?.sval === 'excluded' ? (stats.fragments++, f('sql'), `sql\`excluded.${node.ColumnRef.fields[1].String.sval}\``) : JSON.stringify(node).includes('"excluded"') ? rawExcluded(node, scope) : value(node, scope));
  const condition2 = (node, scope) => (JSON.stringify(node).includes('"excluded"') ? rawExcluded(node, scope) : condition(node, scope));
  const rawExcluded = (node, scope) => { const c = fragment(node, scope); return c.replace(/\$\{excluded\.(\w+)\}/g, 'excluded.$1'); };

  /** the whole statement as sql`…` with tables, columns and values interpolated where that is possible */
  function raw() {
    stats.fragments = 1; use.clear(); f('sql'); setup.length = 0; const reads = !!stmt.SelectStmt || columns.length > 0; if (reads) stats.assertions = columns.length; else stats.assertions = 0;
    const body = (layoutSql ? layoutSql(text) : text).replace(/`/g, '\\`').replace(/\\(?!`)/g, '\\\\').replace(/\$(\d+)/g, (_, i) => '${' + param(+i, true) + '}');
    return `db.execute${reads ? `<{ ${columns.map(c => `${key(c.name)}: ${TS[c.type] ?? 'unknown'}`).join('; ')} }>` : ''}(sql\`${body.trim()}\`)`;
  }
  try { const code = build(); return { code, setup, kind: stats.fragments ? 'fragments' : 'builder', ...stats, imports: [...use] }; }
  catch (e) { if (!(e instanceof Unsupported)) throw e; return { code: raw(), setup, kind: 'raw', reason: e.message, ...stats, imports: [...use] }; }
}
