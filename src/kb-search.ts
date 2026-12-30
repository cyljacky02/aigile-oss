// 知識庫搜尋的文字處理：切詞、命中片段、排序
const MAX_TERMS = 5;
const SECTION_WEIGHT = 5;
const NAME_WEIGHT = 3;

/** 用空白切成最多 5 個詞，不分大小寫去掉重複 */
export function kbTerms(query: string) {
  const terms = new Map<string, string>();
  for (const term of query.split(/\s+/)) {
    const key = term.toLowerCase();
    if (term && !terms.has(key)) terms.set(key, term);
  }
  return [...terms.values()].slice(0, MAX_TERMS);
}
/** LIKE 的「包含這幾個字」；% 和 _ 當一般字元 */
export const likeArg = (text: string) =>
  `%${text.replace(/[%_\\]/g, String.raw`\$&`)}%`;

/** 第一個命中位置前後約 radius 字 */
export function snippet(content: string, terms: string[], radius = 150) {
  const lower = content.toLowerCase();
  const found = terms
    .map((term) => lower.indexOf(term.toLowerCase()))
    .filter((at) => at >= 0);
  const from = Math.max(0, (found.length ? Math.min(...found) : 0) - radius);
  const to = Math.min(content.length, from + radius * 2 + 20);
  const text = content.slice(from, to).replace(/\s+/g, " ").trim();
  return `${from > 0 ? "…" : ""}${text}${to < content.length ? "…" : ""}`;
}

const countOf = (text: string, term: string) => text.split(term).length - 1;
/** 出現越多次越前面；出現在章節或文件名的加權 */
export function rankChunks<
  Row extends { doc_id: string; idx: number; section: string; content: string },
>(rows: Row[], terms: string[], docNames: Map<string, string>) {
  const wanted = terms.map((term) => term.toLowerCase());
  return rows
    .map((row) => {
      const content = row.content.toLowerCase();
      const section = row.section.toLowerCase();
      const name = (docNames.get(row.doc_id) ?? "").toLowerCase();
      const score = wanted.reduce(
        (sum, term) =>
          sum +
          countOf(content, term) +
          SECTION_WEIGHT * countOf(section, term) +
          (name.includes(term) ? NAME_WEIGHT : 0),
        0,
      );
      return { ...row, score };
    })
    .sort(
      (a, b) =>
        b.score - a.score || a.doc_id.localeCompare(b.doc_id) || a.idx - b.idx,
    );
}
