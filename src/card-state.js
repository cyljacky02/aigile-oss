// 卡片狀態（cards.status）與看板欄位（cards.status_id）的寫入 SQL 只在這裡組。
// 這裡不碰資料庫：回傳 [sql, args]，呼叫端放進原本那一批一起跑，原子性照舊。
// 這裡也不檢查能不能從 A 換到 B；權限與條件由呼叫端決定。
// 測試會擋下繞過這個模組的寫入（scripts/card-state-guard.mjs）。

// 進到新的一欄就放最上面：board_order 記當下時間（src/card-order.js）。
import { orderAt } from './card-order.js';

// 沒換欄就不動：狀態相同，或待確認改成已完成（還沒驗收，畫面上仍在「等確認」）。
const staysPut = (from, to) => from === to || (from === '待確認' && to === '已完成');

// 這個模組產生過的 SQL，給測試辨認。放在 globalThis：測試的檢查器不必載入同一份模組
const issued = (globalThis[Symbol.for('aigile.cardStateSql')] ||= new Set());
const own = sql => (issued.add(sql), sql);

// 換狀態；看板欄位一律清掉（回到該狀態的預設欄），放到最上面。
//   card    { seq }；一次改很多張時給 null 並帶 where
//   reason  要記的 card_log：{ by, via, text }；null＝呼叫端自己記
//   set     跟狀態一起改的欄位（值照原樣綁定）
//   setSql  要用算式的欄位：[['欄位 = 算式', [參數]]]
//   where   [條件, 參數]，不給就是這一張
//   prefix  SQL 前面要加的 CTE：[sql, 參數]
// 回傳 { update, log }
export function transition(card, to, reason, { at, set = {}, setSql = [], where = ['seq = ?', [card?.seq]], prefix = ['', []] }) {
  const columns = Object.keys(set);
  const order = `board_order = CASE WHEN (status = ? AND status_id IS NULL)${staysPut('待確認', to) ? " OR status = '待確認'" : ''} THEN board_order ELSE ? END`;
  const assignments = ['status = ?', 'status_id = NULL', order, ...columns.map(k => `${k} = ?`), ...setSql.map(([sql]) => sql),
    'updated_at = ?', 'version = version + 1'];
  const update = [own(`${prefix[0]}UPDATE cards SET ${assignments.join(', ')} WHERE ${where[0]}`),
    [...prefix[1], to, to, orderAt(at), ...columns.map(k => set[k]), ...setSql.flatMap(([, args]) => args), at, ...where[1]]];
  const log = reason
    ? ['INSERT INTO card_log (card_seq, at, by_id, via, text) VALUES (?,?,?,?,?)', [card.seq, at, reason.by, reason.via, reason.text]]
    : null;
  return { update, log };
}

// 改一張卡的任意欄位（版本相符才寫）。狀態或專案換了，看板欄位跟著清掉
export function edit(card, set, at) {
  const newProject = set.project && set.project !== card.project;
  if ((set.status && set.status !== card.status) || newProject) {
    set = { ...set, status_id: null, ...(newProject || !staysPut(card.status, set.status) ? { board_order: orderAt(at) } : {}) };
  }
  const columns = Object.keys(set);
  return [own(`UPDATE cards SET ${columns.map(k => `${k} = ?, `).join('')}updated_at = ?, version = version + 1 WHERE seq = ? AND version = ?`),
    [...columns.map(k => set[k]), at, card.seq, card.version]];
}

// 只搬看板欄位，狀態不變。keepOrder：整欄併過去或本來就在這一欄，順序照舊；不然放最上面
export function moveColumn(statusId, at, [where, args], { keepOrder = false } = {}) {
  return [own(`UPDATE cards SET status_id = ?, ${keepOrder ? '' : 'board_order = ?, '}updated_at = ?, version = version + 1 WHERE ${where}`), [statusId, ...(keepOrder ? [] : [orderAt(at)]), at, ...args]];
}

// 新增卡片（含初始狀態）。row＝{ 欄位: 值 }；沒給順序（新卡、舊備份）就用更新時間
//   when  [接在 SELECT 後面的條件, 參數]：條件成立才新增
//   tail  接在最後面，例如 ON CONFLICT
export function insert(row, { when = null, tail = '' } = {}) {
  row = { ...row, board_order: row.board_order ?? orderAt(row.updated_at) };
  const columns = Object.keys(row), marks = columns.map(() => '?').join(',');
  const values = when ? `SELECT ${marks}${when[0]}` : `VALUES (${marks})`;
  return [own(`INSERT INTO cards (${columns.join(', ')}) ${values}${tail}`), [...columns.map(k => row[k]), ...(when ? when[1] : [])]];
}
