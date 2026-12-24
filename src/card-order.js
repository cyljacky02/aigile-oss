// 卡片順序（cards.board_order）：全專案共用一把尺，數字大的在欄內上面，同值時 seq 大的在上面。
// 進到一欄就拿當下時間（微秒），所以新來的一定在最上面；手動擺放取上下兩張的中間值。
// 一律用整數：Postgres 轉接層會把小數四捨五入（src/db-pg-core.js）。
// 排序不算更新卡片：不動 updated_at、version，也不寫紀錄（docs/adr/0001-card-order-is-not-a-card-update.md）。
const UNITS_PER_MS = 1000;
const STEP = 1000 * UNITS_PER_MS;
const MOVE = 'UPDATE cards SET board_order = ?, board_moved_at = ? WHERE seq = ?';
const LIVE = "status <> '已封存'";

export const orderAt = at => (Date.parse(at) || 0) * UNITS_PER_MS;

export function createCardOrder({ db, nowIso }) {
  // anchor 旁邊那一張的順序值；沒有就回 null
  async function neighbour(card, anchor, above) {
    const [op, dir] = above ? ['>', 'ASC'] : ['<', 'DESC'];
    const row = await db.get(`SELECT board_order FROM cards WHERE project = ? AND seq <> ? AND ${LIVE}
      AND (board_order ${op} ? OR (board_order = ? AND seq ${op} ?)) ORDER BY board_order ${dir}, seq ${dir} LIMIT 1`,
    card.project, card.seq, anchor.board_order, anchor.board_order, anchor.seq);
    return row ? Number(row.board_order) : null;
  }
  async function top(card) {
    const row = await db.get(`SELECT MAX(board_order) AS n FROM cards WHERE project = ? AND seq <> ? AND ${LIVE}`, card.project, card.seq);
    return Math.max(orderAt(nowIso()), Number(row?.n ?? 0) + UNITS_PER_MS);
  }
  // 兩張之間塞不下了：整個專案重新拉開間距，彼此順序不變
  async function respace(card, anchor, above, at) {
    const rows = await db.all(`SELECT seq FROM cards WHERE project = ? AND seq <> ? AND ${LIVE} ORDER BY board_order DESC, seq DESC`, card.project, card.seq);
    const seqs = rows.map(row => Number(row.seq));
    seqs.splice(seqs.indexOf(Number(anchor.seq)) + (above ? 0 : 1), 0, Number(card.seq));
    const start = orderAt(at);
    await db.batch(seqs.map((seq, i) => [MOVE, [start - i * STEP, at, seq]]));
    return start - seqs.indexOf(Number(card.seq)) * STEP;
  }

  // 放到 anchor 的上面或下面；沒有 anchor 就是最上面。respaced＝其他卡的順序值也換了
  async function place(card, anchor, above) {
    const at = nowIso();
    let order;
    if (!anchor) order = await top(card);
    else {
      const from = Number(anchor.board_order), next = await neighbour(card, anchor, above);
      if (next === null) order = above ? await top(card) : from - STEP;
      else {
        order = Math.floor((from + next) / 2);
        if (order === from || order === next) return { boardOrder: await respace(card, anchor, above, at), boardMovedAt: at, respaced: true };
      }
    }
    await db.run(MOVE, order, at, card.seq);
    return { boardOrder: order, boardMovedAt: at };
  }

  return { place };
}

// 看板載入有上限：各欄輪流取，每欄從最上面開始，才不會漏掉特地排在前面的卡
// columnOf(card) 回傳那張卡在看板上的欄
export function topOfColumnsFirst(cards, columnOf) {
  const seen = new Map(), place = new Map();
  const sorted = [...cards].sort((a, b) => b.board_order - a.board_order || b.seq - a.seq);
  for (const c of sorted) {
    const column = columnOf(c);
    const n = seen.get(column) || 0;
    seen.set(column, n + 1);
    place.set(c.seq, n);
  }
  return sorted.sort((a, b) => place.get(a.seq) - place.get(b.seq));
}
