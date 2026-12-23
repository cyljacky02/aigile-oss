// Postgres 轉接用的 SQL 轉譯（純函式）：業務程式的查詢在這裡換成 Postgres 寫法。只改字串常值與註解以外的部分。
//   ? → $1…、IN (SELECT value FROM json_each(?)) → = ANY($n)（參數改成陣列）、FROM json_each(?) → json_array_elements、INSERT OR IGNORE → ON CONFLICT DO NOTHING、instr → strpos、json_valid、
//   LIKE → ILIKE（不分英文大小寫）、索引提示 +欄位 拿掉、CAST(… AS INTEGER) → BIGINT、PRAGMA table_info

// 把 SQL 切成「程式碼」與「字串、識別字、註解」兩種片段，只把程式碼片段交給 fn 改
export function mapCode(sql, fn) {
  let out = '', code = '', i = 0;
  const flush = () => { if (code) { out += fn(code); code = ''; } };
  while (i < sql.length) {
    const c = sql[i];
    if (c === "'" || c === '"') {
      flush();
      let j = i + 1;
      for (;;) {
        if (j >= sql.length) break;
        if (sql[j] === c) { if (sql[j + 1] === c) { j += 2; continue; } break; }
        j++;
      }
      out += sql.slice(i, j + 1); i = j + 1;
    } else if (c === '-' && sql[i + 1] === '-') {
      flush();
      const j = sql.indexOf('\n', i);
      const end = j < 0 ? sql.length : j;
      out += sql.slice(i, end); i = end;
    } else { code += c; i++; }
  }
  flush();
  return out;
}

const pragmaInfo = t => `SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = '${t}' AND column_name <> 'rowid' ORDER BY ordinal_position`;

// 查詢：回傳 { text, arrays }；arrays＝要從 JSON 字串轉成陣列的參數位置（從 0 起）
export function queryToPg(sql) {
  const pragma = /^\s*PRAGMA\s+table_info\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*;?\s*$/i.exec(sql);
  if (pragma) return { text: pragmaInfo(pragma[1]), arrays: [] };
  let n = 0;
  const arrays = [];
  let orIgnore = false;
  // 先處理固定的 JSON 路徑，避免把 SQL 字串常值當作參數。
  sql = sql.replace(/\bFROM\s+json_each\(\s*([A-Za-z_][\w.]*)\s*,\s*'\$\.([A-Za-z_]\w*)'\s*\)/gi,
    "FROM json_array_elements_text($1::json -> '$2') AS j(value)");
  sql = sql.replace(/\bjson_extract\(\s*([A-Za-z_][\w.]*)\s*,\s*'\$\.([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+)'\s*\)/g,
    (_, col, keys) => `(${col}::json #>> '{${keys.replaceAll('.', ',')}}')`);
  // json_extract(欄位, '$.key') → (欄位::json ->> 'key')
  sql = sql.replace(/\bjson_extract\(\s*([A-Za-z_][\w.]*)\s*,\s*'\$\.([A-Za-z_]\w*)'\s*\)/g, "($1::json ->> '$2')");
  let text = mapCode(sql, code => code
    .replace(/\bINSERT\s+OR\s+IGNORE\s+INTO\b/gi, () => { orIgnore = true; return 'INSERT INTO'; })
    .replace(/\b(NOT\s+)?IN\s*\(\s*SELECT\s+value\s+FROM\s+json_each\(\s*\?\s*\)\s*\)|\bFROM\s+json_each\(\s*\?\s*\)|\?/gi, (m, not) => {
      if (m === '?') return '$' + ++n;
      if (/^FROM/i.test(m)) return `FROM json_array_elements($${++n}::json) AS j(value)`; // 一次插入多列：INSERT … SELECT … FROM json_each(?)
      arrays.push(n); return (not ? '<> ALL($' : '= ANY($') + ++n + ')';
    })
    .replace(/\bLIKE\b/gi, 'ILIKE')
    .replace(/\binstr\(/gi, 'strpos(') // 一樣從 1 起算、找不到回 0
    .replace(/\bjson_valid\(([^()]*)\)/gi, "pg_input_is_valid($1, 'json')") // Postgres 16 以上
    .replace(/\b(AND|OR|WHERE|ON)(\s+)\+(?=[A-Za-z_])/gi, '$1$2')
    .replace(/\bAS\s+INTEGER\s*\)/gi, 'AS BIGINT)'));
  if (orIgnore) text = appendOnConflict(text);
  return { text, arrays };
}

// INSERT OR IGNORE：句尾（RETURNING 前）補 ON CONFLICT DO NOTHING
function appendOnConflict(stmt) {
  const body = stmt.replace(/;\s*$/, '');
  const marked = mapCode(body, code => code.replace(/\bRETURNING\b/gi, '\u0001RETURNING'));
  const at = marked.indexOf('\u0001');
  if (at < 0) return body + ' ON CONFLICT DO NOTHING';
  return marked.slice(0, at) + 'ON CONFLICT DO NOTHING ' + marked.slice(at + 1);
}
