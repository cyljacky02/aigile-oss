-- Drizzle 寫不出來的部分：排序規則、起始資料、view、函式和觸發器。每一句都要能重複執行。
-- scripts/db-schema.mjs 把資料表插在標記的位置，合成 src/schema.sql
CREATE COLLATION IF NOT EXISTS nocase (provider = icu, locale = 'und-u-ks-level2', deterministic = false);
-- <資料表>
INSERT INTO workspaces (id) VALUES ('default') ON CONFLICT (id) DO NOTHING;
INSERT INTO app_settings (key, value) VALUES ('isolation_since', '1970-01-01T00:00:00.000Z') ON CONFLICT DO NOTHING;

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

-- 對外投遞：卡片或審查一改，就在同一個交易裡排進 flow_deliveries
CREATE OR REPLACE FUNCTION aigile_enqueue_flow_delivery(
  project_id text, card_id bigint, card_type text, card_title text,
  card_status text, card_owner text, event_at text, event_name text
) RETURNS void LANGUAGE sql SET search_path FROM CURRENT AS $$
  INSERT INTO flow_deliveries
    (id, project, conn_id, conn_name, kind, event, card_seq, input, state,
     max_tries, next_at, created_at, updated_at)
  SELECT 'dlv_' || replace(gen_random_uuid()::text, '-', ''),
    project_id, conn ->> 'id', conn ->> 'name', 'event', event_name, card_id,
    jsonb_build_object('title', card_title, 'status', card_status, 'ownerId', card_owner,
      'endpoint', conn ->> 'urlEnc', 'at', event_at)::text,
    'queued', 1 + COALESCE((conn ->> 'retry')::bigint, 2), ts, ts, ts
  FROM app_settings a
  CROSS JOIN LATERAL jsonb_array_elements(a.value::jsonb -> 'conns') AS c(conn)
  CROSS JOIN (SELECT floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint AS ts) n
  WHERE a.key = 'flowExt:' || project_id
    AND NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'restore_state')
    AND (a.value::jsonb ->> 'on') IN ('true', '1')
    AND COALESCE(conn ->> 'enabled', 'true') IN ('true', '1')
    AND COALESCE(conn ->> 'kind', 'notify') <> 'act'
    AND conn -> 'subscriptions' ? event_name
    AND ((COALESCE(jsonb_array_length(conn -> 'cardTypes'), 0) = 0 AND card_type <> '人類紀錄')
      OR conn -> 'cardTypes' ? card_type);
$$;

CREATE OR REPLACE FUNCTION aigile_flow_delivery_from_card()
RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM aigile_enqueue_flow_delivery(NEW.project, NEW.seq, NEW.type, NEW.title,
      NEW.status, NEW.owner_id, NEW.created_at, 'card.created');
  ELSE
    IF OLD.status IS DISTINCT FROM NEW.status THEN
      PERFORM aigile_enqueue_flow_delivery(NEW.project, NEW.seq, NEW.type, NEW.title,
        NEW.status, NEW.owner_id, NEW.updated_at, 'card.status');
      IF NEW.status = '已完成' THEN
        PERFORM aigile_enqueue_flow_delivery(NEW.project, NEW.seq, NEW.type, NEW.title,
          NEW.status, NEW.owner_id, NEW.updated_at, 'card.closed');
      END IF;
    END IF;
    IF OLD.owner_id IS DISTINCT FROM NEW.owner_id THEN
      PERFORM aigile_enqueue_flow_delivery(NEW.project, NEW.seq, NEW.type, NEW.title,
        NEW.status, NEW.owner_id, NEW.updated_at, 'card.owner');
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION aigile_flow_delivery_from_review()
RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  PERFORM aigile_enqueue_flow_delivery(c.project, c.seq, c.type, c.title, c.status,
    c.owner_id, NEW.at, 'review.' || NEW.ev)
    FROM cards c WHERE c.seq = NEW.card_seq AND c.project = NEW.project;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER flow_deliver_card_created
  AFTER INSERT ON cards FOR EACH ROW EXECUTE FUNCTION aigile_flow_delivery_from_card();
CREATE OR REPLACE TRIGGER flow_deliver_card_updated
  AFTER UPDATE OF status, owner_id ON cards FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.owner_id IS DISTINCT FROM NEW.owner_id)
  EXECUTE FUNCTION aigile_flow_delivery_from_card();
CREATE OR REPLACE TRIGGER flow_deliver_review
  AFTER INSERT ON card_reviews FOR EACH ROW WHEN (NEW.ev IN ('request', 'pass', 'changes'))
  EXECUTE FUNCTION aigile_flow_delivery_from_review();
