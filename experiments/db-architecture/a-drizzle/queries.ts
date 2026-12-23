// Alternatives A and C: the same Drizzle query code. How it is wired to a database is in native.ts (A) and ../c-drizzle-one-schema/wiring.ts (C).
import { and, asc, desc, eq, exists, gte, inArray, isNull, lt, lte, or, sql, type SQL } from "drizzle-orm";
import type { SQLiteAsyncDatabase, SQLiteColumn } from "drizzle-orm/sqlite-core";
import type * as sqliteTables from "./schema.sqlite.ts";
import { json, type Queries, type Statement } from "../shared/contract.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Orm = SQLiteAsyncDatabase<any, any, any>;
export interface Built { toSQL(): { sql: string; params: unknown[] } }
export interface Wiring {
  orm: Orm;
  tables: typeof sqliteTables;
  /** One parameter however long the list is: D1 allows 100 parameters per query */
  inList(column: SQLiteColumn, list: unknown[]): SQL;
  /** One transaction that passes the restore lock */
  write(build: (orm: Orm) => Built[]): Promise<{ changes: number; rows: Record<string, unknown>[] }[]>;
  statement(query: Built): Statement;
}

export function createQueries({ orm, tables, inList, write, statement }: Wiring): Queries {
  const { audit_log, cards, card_flows, card_log, card_steps, flow_deliveries, messages, project_templates, projects } = tables;
  const run = async (build: (orm: Orm) => Built) => (await write((tx) => [build(tx)]))[0].changes;
  const template = { id: project_templates.id, name: project_templates.name, visibility: project_templates.visibility, statuses_json: project_templates.statuses_json };
  const active = (workspace: string) => and(eq(project_templates.workspace_id, workspace), isNull(project_templates.retired_at));
  const newDelivery = (tx: Orm, row: Parameters<Queries["deliveryStatement"]>[0]) =>
    tx.insert(flow_deliveries)
      .values({ ...row, input: JSON.stringify(row.input), state: "queued", next_at: row.created_at, updated_at: row.created_at })
      .onConflictDoNothing({ target: flow_deliveries.id });

  // Inserts into the 11 tables with an automatic number must name their columns: otherwise Drizzle's SQLite dialect
  // writes the number as null, which PostgreSQL refuses (this only matters for C, and only shows on PostgreSQL).
  return {
    projectIds: async (workspace) => orm.select({ id: projects.id }).from(projects).where(eq(projects.workspace_id, workspace)),

    auditRows: async (f) =>
      orm
        .select({ seq: audit_log.seq, action: audit_log.action, actor_id: audit_log.actor_id, project: audit_log.project, target_id: audit_log.target_id, at: audit_log.at, detail: audit_log.detail })
        .from(audit_log)
        .where(
          and(
            eq(audit_log.workspace_id, f.workspace),
            or(isNull(audit_log.project), inList(audit_log.project, f.allowed)),
            f.project === undefined ? undefined : eq(audit_log.project, f.project),
            f.action === undefined ? undefined : eq(audit_log.action, f.action),
            f.actorId === undefined ? undefined : eq(audit_log.actor_id, f.actorId),
            f.from === undefined ? undefined : gte(audit_log.at, f.from),
            f.until === undefined ? undefined : lt(audit_log.at, f.until),
            f.before === undefined ? undefined : lt(audit_log.seq, f.before),
          ),
        )
        .orderBy(desc(audit_log.seq))
        .limit(f.limit),

    timingCohort: async (project, since, { actor, flow, type }) =>
      orm
        .select({
          seq: cards.seq, project: cards.project, proj_no: cards.proj_no, title: cards.title, type: cards.type, status: cards.status, created_at: cards.created_at,
          done_at: cards.done_at, verified_at: cards.verified_at, updated_at: cards.updated_at, flow_id: card_flows.flow_id, snapshot: card_flows.snapshot, state: card_flows.state,
        })
        .from(cards)
        .leftJoin(card_flows, eq(card_flows.card_seq, cards.seq))
        .where(
          and(
            eq(cards.project, project),
            gte(cards.updated_at, since),
            inArray(cards.type, ["工作", "阻塞", "決策"]),
            flow ? eq(card_flows.flow_id, flow) : undefined,
            type ? eq(cards.type, type) : undefined,
            actor
              ? exists(orm.select({ id: card_log.id }).from(card_log).where(and(eq(card_log.card_seq, cards.seq), eq(card_log.via, "認領"), eq(card_log.by_id, actor))))
              : undefined,
          ),
        )
        .orderBy(desc(cards.updated_at), desc(cards.seq)),
    timingLogs: async (list) =>
      orm.select({ card_seq: card_log.card_seq, at: card_log.at, by_id: card_log.by_id, via: card_log.via, text: card_log.text })
        .from(card_log).where(inList(card_log.card_seq, list)).orderBy(asc(card_log.card_seq), asc(card_log.id)),
    timingSteps: async (list) =>
      orm.select({ card_seq: card_steps.card_seq, flow_id: card_steps.flow_id, step_id: card_steps.step_id, status: card_steps.status, at: card_steps.at })
        .from(card_steps).where(inList(card_steps.card_seq, list)).orderBy(asc(card_steps.card_seq), asc(card_steps.at)),

    templateList: async (workspace) => orm.select(template).from(project_templates).where(active(workspace)).orderBy(asc(project_templates.name), asc(project_templates.id)),
    templateFind: async (workspace, id) => (await orm.select(template).from(project_templates).where(and(active(workspace), eq(project_templates.id, id))))[0] ?? null,
    async templateInsert(workspace, row) {
      await run((tx) => tx.insert(project_templates).values({ ...row, workspace_id: workspace }));
    },
    templateUpdate: (workspace, row, set) =>
      run((tx) =>
        tx.update(project_templates).set(set).where(
          and(active(workspace), eq(project_templates.id, row.id), eq(project_templates.name, row.name), eq(project_templates.visibility, row.visibility), eq(project_templates.statuses_json, row.statuses_json)),
        ),
      ),

    deliveryStatement: (row) => statement(newDelivery(orm, row)),
    async messageWithDeliveries(message, deliveries) {
      await write((tx) => [tx.insert(messages, "id", "author_id", "text", "project", "request_id", "created_at").values(message), ...deliveries.map((row) => newDelivery(tx, row))]);
    },
    deliveryRecord: (meta, out, state) =>
      run((tx) =>
        tx.insert(flow_deliveries)
          .values({ ...meta, state, updated_at: Date.now(), ...result(out) })
          .onConflictDoUpdate({
            target: flow_deliveries.id,
            set: Object.fromEntries(
              (["state", "tries", "updated_at", "target_hash", "request", "response", "status", "ms", "error", "replayable"] as const).map((c) => [c, sql.raw(`excluded.${c}`)]),
            ),
            setWhere: lte(flow_deliveries.tries, sql.raw("excluded.tries")),
          }),
      ),
    deliveryClaim: (id, now, retryMs) =>
      run((tx) =>
        tx.update(flow_deliveries)
          .set({ state: "sending", tries: sql`${flow_deliveries.tries} + 1`, next_at: now + retryMs, updated_at: now })
          .where(and(eq(flow_deliveries.id, id), inArray(flow_deliveries.state, ["queued", "sending"]), lte(flow_deliveries.next_at, now), lt(flow_deliveries.tries, flow_deliveries.max_tries))),
      ),
    deliveryFinish: (row, out, card, nextAt) =>
      run((tx) =>
        tx.update(flow_deliveries)
          .set({ state: nextAt ? "queued" : out.ok ? "ok" : "failed", next_at: nextAt, card_key: card, ...(nextAt === null && { input: null }), updated_at: Date.now(), ...result(out) })
          .where(and(eq(flow_deliveries.id, row.id), eq(flow_deliveries.state, "sending"), eq(flow_deliveries.tries, row.tries))),
      ),
    deliveryDue: async (now, count) => orm.select({ id: flow_deliveries.id }).from(flow_deliveries).where(lte(flow_deliveries.next_at, now)).orderBy(asc(flow_deliveries.next_at)).limit(count),
    async deliveryGet(id) {
      const [row] = await orm.select().from(flow_deliveries).where(eq(flow_deliveries.id, id));
      if (!row) return null;
      if ("rowid" in row) delete row.rowid; // the PostgreSQL schema has a hidden rowid column
      return row;
    },
    deliveryExpire: (before) =>
      run((tx) =>
        tx.delete(flow_deliveries).where(
          inArray(flow_deliveries.id, tx.select({ id: flow_deliveries.id }).from(flow_deliveries).where(lt(flow_deliveries.created_at, before)).orderBy(asc(flow_deliveries.created_at)).limit(100)),
        ),
      ),

    async addCardNote(card, at, by, text) {
      const [note] = await write((tx) => [tx.insert(card_log, "card_seq", "at", "by_id", "via", "text").values({ card_seq: card, at, by_id: by, via: "備註", text }).returning({ id: card_log.id })]);
      return Number(note.rows[0].id);
    },
  };
}
const result = (out: Parameters<Queries["deliveryRecord"]>[1]) => ({
  target_hash: out.targetHash ?? null, request: json(out.request), response: out.response ?? null, status: out.status ?? null,
  ms: out.ms ?? null, error: out.error ?? null, replayable: out.replayable ? 1 : 0,
});
