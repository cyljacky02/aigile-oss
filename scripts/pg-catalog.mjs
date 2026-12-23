// 一個 Postgres schema 的完整結構，照名稱排好，可以直接比對兩個站是不是一樣。
// 欄位順序不比：從舊版升級的站新欄位加在最後面，跟全新安裝本來就不同，程式也不依賴它。

const QUERIES = {
  columns: `SELECT c.relname AS "table", a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS required, a.attidentity AS identity,
      co.collname AS collation, pg_get_expr(d.adbin, d.adrelid) AS "default"
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
      LEFT JOIN pg_collation co ON co.oid = a.attcollation AND a.attcollation <> 0
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE c.relnamespace = $1::regnamespace AND c.relkind IN ('r', 'v') AND a.attnum > 0 AND NOT a.attisdropped`,
  constraints: `SELECT c.relname AS "table", con.contype AS type, con.condeferrable AS "deferrable", pg_get_constraintdef(con.oid) AS definition
    FROM pg_constraint con JOIN pg_class c ON c.oid = con.conrelid WHERE con.connamespace = $1::regnamespace AND con.contype <> 'n'`,
  indexes: 'SELECT tablename AS "table", indexname AS name, indexdef AS definition FROM pg_indexes WHERE schemaname = $1::text',
  triggers: `SELECT c.relname AS "table", t.tgname AS name, t.tgenabled AS enabled, pg_get_triggerdef(t.oid) AS definition
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = $1::regnamespace AND NOT t.tgisinternal`,
  functions: 'SELECT proname AS name, pg_get_functiondef(oid) AS definition FROM pg_proc WHERE pronamespace = $1::regnamespace',
  views: 'SELECT viewname AS name, definition FROM pg_views WHERE schemaname = $1::text',
};

/** 回傳 { columns: [...], constraints: [...], … }，每一項是一行文字 */
export async function catalog(client, schema) {
  const result = {};
  for (const [kind, sql] of Object.entries(QUERIES)) {
    const { rows } = await client.query(sql, [schema]);
    result[kind] = rows.map(row => JSON.stringify(row).replaceAll(`${schema}.`, '').replaceAll(`\\"${schema}\\"`, '<schema>').replaceAll(`'${schema}'`, '<schema>').replaceAll(schema, '<schema>')).sort();
  }
  return result;
}
