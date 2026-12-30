-- 流程的「輪到你做／請你判／請你點頭」通知：步驟已經完成或略過、或卡片已結案，卻還掛在「要你回覆」的，一次標為已處理。
-- 只動 request_id 是流程自動發的（flowdoer_／flowv2_ 開頭）、且對應步驟已經過了的；人工發的訊息與還在等的通知不動。
-- 之後平台會在步驟完成、略過、改派、結案時自己收掉，這支只清舊的。
-- 比對一律用 substr／strpos（PostgreSQL 沒有 instr，這份是 Postgres 版，SQLite／D1 版在上一層同名檔），不用 LIKE：正式 D1 的 LIKE 樣式長度上限很短，串接 step_id 的樣式會報「LIKE or GLOB pattern too complex」。
UPDATE notifications SET status = 'acked', acked_at = CURRENT_TIMESTAMP
WHERE status = 'pending' AND message_id IN (
  SELECT m.id FROM messages m
  JOIN card_steps cs ON cs.status IN ('done', 'skipped')
    AND (substr(m.request_id, 1, length('flowdoer_' || cs.card_seq || '_' || cs.step_id || '_')) = 'flowdoer_' || cs.card_seq || '_' || cs.step_id || '_'
      OR (substr(m.request_id, 1, 7) = 'flowv2_' AND strpos(m.request_id, '_' || cs.card_seq || '_' || cs.step_id || '_') > 7))
  WHERE substr(m.request_id, 1, 4) = 'flow'
);
UPDATE notifications SET status = 'acked', acked_at = CURRENT_TIMESTAMP
WHERE status = 'pending' AND message_id IN (
  SELECT m.id FROM messages m
  JOIN cards c ON c.status IN ('已完成', '已取消', '已封存')
    AND (substr(m.request_id, 1, length('flowdoer_' || c.seq || '_')) = 'flowdoer_' || c.seq || '_'
      OR substr(m.request_id, 1, length('flowv2_ask_' || c.seq || '_')) = 'flowv2_ask_' || c.seq || '_'
      OR substr(m.request_id, 1, length('flowv2_judge_' || c.seq || '_')) = 'flowv2_judge_' || c.seq || '_'
      OR substr(m.request_id, 1, length('flowv2_aichoose_ask_' || c.seq || '_')) = 'flowv2_aichoose_ask_' || c.seq || '_')
  WHERE substr(m.request_id, 1, 4) = 'flow'
);
