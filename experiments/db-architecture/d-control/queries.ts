// Alternative D: the production SQL, unchanged, with row types generated from schema.sql.
import { json, type AuditRow, type CardRow, type DeliveryRow, type Exec, type LogRow, type Queries, type StepRow, type TemplateRow } from "../shared/contract.ts";

const ACTIVE = "workspace_id = ? AND retired_at IS NULL";
const TEMPLATE = "id, name, visibility, statuses_json";

export function createQueries(db: Exec): Queries {
  const all = <Row>(sql: string, ...args: unknown[]) => db.all<Row>([sql, args]);
  const run = async (sql: string, ...args: unknown[]) => (await db.write([[sql, args]]))[0].changes;
  const deliveryStatement: Queries["deliveryStatement"] = (row) => [
    `INSERT INTO flow_deliveries
    (id, project, conn_id, conn_name, kind, event, card_seq, card_key, input, state, max_tries, next_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
    [row.id, row.project, row.conn_id, row.conn_name, row.kind, row.event, row.card_seq ?? null, row.card_key ?? null,
      JSON.stringify(row.input), row.max_tries, row.created_at, row.created_at, row.created_at],
  ];
  return {
    projectIds: (workspace) => all<{ id: string }>("SELECT id FROM projects WHERE workspace_id = ?", workspace),

    auditRows(f) {
      const where = ["workspace_id = ?", "(project IS NULL OR project IN (SELECT value FROM json_each(?)))"];
      const args: unknown[] = [f.workspace, JSON.stringify(f.allowed)];
      const filter = (clause: string, value: unknown) => {
        if (value === undefined) return;
        where.push(clause);
        args.push(value);
      };
      filter("project = ?", f.project);
      filter("action = ?", f.action);
      filter("actor_id = ?", f.actorId);
      filter("at >= ?", f.from);
      filter("at < ?", f.until);
      filter("seq < ?", f.before);
      return all<AuditRow>(`SELECT seq, action, actor_id, project, target_id, at, detail FROM audit_log WHERE ${where.join(" AND ")} ORDER BY seq DESC LIMIT ?`, ...args, f.limit);
    },

    timingCohort(project, since, { actor, flow, type }) {
      const filters: [string, string][] = [];
      if (flow) filters.push(["AND f.flow_id = ?", flow]);
      if (type) filters.push(["AND c.type = ?", type]);
      if (actor) filters.push(["AND EXISTS (SELECT 1 FROM card_log l WHERE l.card_seq = c.seq AND l.via = '認領' AND l.by_id = ?)", actor]);
      return all<CardRow>(
        `SELECT c.seq, c.project, c.proj_no, c.title, c.type, c.status, c.created_at, c.done_at, c.verified_at, c.updated_at,
        f.flow_id, f.snapshot, f.state FROM cards c LEFT JOIN card_flows f ON f.card_seq = c.seq
        WHERE c.project = ? AND c.updated_at >= ? AND c.type IN ('工作', '阻塞', '決策')
        ${filters.map(([clause]) => clause).join(" ")}
        ORDER BY c.updated_at DESC, c.seq DESC`,
        project, since, ...filters.map(([, value]) => value),
      );
    },
    timingLogs: (cards) =>
      all<LogRow>("SELECT card_seq, at, by_id, via, text FROM card_log WHERE card_seq IN (SELECT value FROM json_each(?)) ORDER BY card_seq, id", JSON.stringify(cards)),
    timingSteps: (cards) =>
      all<StepRow>("SELECT card_seq, flow_id, step_id, status, at FROM card_steps WHERE card_seq IN (SELECT value FROM json_each(?)) ORDER BY card_seq, at", JSON.stringify(cards)),

    templateList: (workspace) => all<TemplateRow>(`SELECT ${TEMPLATE} FROM project_templates WHERE ${ACTIVE} ORDER BY name, id`, workspace),
    templateFind: async (workspace, id) => (await all<TemplateRow>(`SELECT ${TEMPLATE} FROM project_templates WHERE ${ACTIVE} AND id = ?`, workspace, id))[0] ?? null,
    async templateInsert(workspace, row) {
      await run("INSERT INTO project_templates (id, workspace_id, name, visibility, statuses_json) VALUES (?,?,?,?,?)", row.id, workspace, row.name, row.visibility, row.statuses_json);
    },
    templateUpdate(workspace, row, set) {
      const columns = Object.keys(set) as (keyof typeof set)[];
      return run(
        `UPDATE project_templates SET ${columns.map((column) => `${column} = ?`).join(", ")}
        WHERE ${ACTIVE} AND id = ? AND name = ? AND visibility = ? AND statuses_json = ?`,
        ...columns.map((column) => set[column]), workspace, row.id, row.name, row.visibility, row.statuses_json,
      );
    },

    deliveryStatement,
    async messageWithDeliveries(m, deliveries) {
      await db.write([
        ["INSERT INTO messages (id, author_id, text, project, request_id, created_at) VALUES (?, ?, ?, ?, ?, ?)", [m.id, m.author_id, m.text, m.project, m.request_id, m.created_at]],
        ...deliveries.map(deliveryStatement),
      ]);
    },
    deliveryRecord: (meta, out, state) =>
      run(
        `INSERT INTO flow_deliveries
        (id, project, conn_id, conn_name, kind, event, card_seq, card_key, state, tries, created_at, updated_at, target_hash, request, response, status, ms, error, replayable)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET state=excluded.state, tries=excluded.tries, updated_at=excluded.updated_at,
          target_hash=excluded.target_hash, request=excluded.request, response=excluded.response, status=excluded.status,
          ms=excluded.ms, error=excluded.error, replayable=excluded.replayable WHERE flow_deliveries.tries <= excluded.tries`,
        meta.id, meta.project, meta.conn_id ?? null, meta.conn_name ?? null, meta.kind, meta.event, meta.card_seq ?? null, meta.card_key ?? null,
        state, meta.tries, meta.created_at, Date.now(), out.targetHash ?? null, json(out.request), out.response ?? null, out.status ?? null,
        out.ms ?? null, out.error ?? null, out.replayable ? 1 : 0,
      ),
    deliveryClaim: (id, now, retryMs) =>
      run(
        `UPDATE flow_deliveries SET state='sending', tries=tries+1, next_at=?, updated_at=?
        WHERE id=? AND state IN ('queued','sending') AND next_at<=? AND tries<max_tries`,
        now + retryMs, now, id, now,
      ),
    deliveryFinish: (row, out, card, nextAt) =>
      run(
        `UPDATE flow_deliveries SET state=?, next_at=?, card_key=?, input=CASE WHEN CAST(? AS BIGINT) IS NULL THEN NULL ELSE input END,
        updated_at=?, target_hash=?, request=?, response=?, status=?, ms=?, error=?, replayable=?
        WHERE id=? AND state='sending' AND tries=?`,
        nextAt ? "queued" : out.ok ? "ok" : "failed", nextAt, card, nextAt, Date.now(), out.targetHash ?? null, json(out.request),
        out.response ?? null, out.status ?? null, out.ms ?? null, out.error ?? null, out.replayable ? 1 : 0, row.id, row.tries,
      ),
    deliveryDue: (now, count) => all<{ id: string }>("SELECT id FROM flow_deliveries WHERE next_at<=? ORDER BY next_at LIMIT ?", now, count),
    deliveryGet: async (id) => (await all<DeliveryRow>("SELECT * FROM flow_deliveries WHERE id=?", id))[0] ?? null,
    deliveryExpire: (before) =>
      run("DELETE FROM flow_deliveries WHERE id IN (SELECT id FROM flow_deliveries WHERE created_at < ? ORDER BY created_at LIMIT 100)", before),

    async addCardNote(card, at, by, text) {
      const [note] = await db.write([["INSERT INTO card_log (card_seq, at, by_id, via, text) VALUES (?,?,?,?,?) RETURNING id", [card, at, by, "備註", text]]]);
      return Number(note.rows[0].id);
    },
  };
}
