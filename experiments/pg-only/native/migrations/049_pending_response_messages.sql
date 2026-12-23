-- 同一則訊息和同一位回覆人只有一筆事項，涵蓋升級前及以後的收件資料。
-- 訊息、通知和已處理紀錄仍存各自的原始狀態，避免複製後漏掉關閉。
CREATE OR REPLACE VIEW pending_response_messages AS
SELECT n.id AS notification_id, n.recipient_id, n.message_id, m.project, m.workspace_id, m.created_at
FROM notifications n
JOIN messages m ON m.id = n.message_id
WHERE n.status = 'pending'
  AND m.deleted_at IS NULL
  AND strpos(m.reply_from, '"' || n.recipient_id || '"') > 0
  AND NOT EXISTS (SELECT 1 FROM decision_resolutions r WHERE r.message_id = m.id)
  AND (LTRIM(m.text) NOT ILIKE '[需確認]%' OR NOT EXISTS (
    SELECT 1 FROM participants recipient WHERE recipient.kind = 'human'
      AND strpos(m.reply_from, '"' || recipient.id || '"') > 0
  ) OR NOT EXISTS (
    SELECT 1 FROM messages r JOIN participants p ON p.id = r.author_id
    WHERE r.reply_to = m.id AND r.deleted_at IS NULL
      AND (p.kind = 'human' OR (p.kind = 'ai' AND p.role_key = 'PO' AND LTRIM(r.text) ILIKE '[決策紀錄%'))
  ));
