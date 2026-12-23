// Alternative B: Kysely writes the SQL, the existing driver code runs it. No dialect package is needed:
// Kysely's own compilers are used without a driver.
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, SqliteAdapter, SqliteIntrospector, SqliteQueryCompiler, sql, type Compilable, type Expression, type Generated } from "kysely";
import type { Optional, Tables } from "../shared/tables.ts";
import { json, type Exec, type NewDelivery, type Queries, type Statement } from "../shared/contract.ts";

export type Database = {
  [T in keyof Tables]: { [C in keyof Tables[T]]: C extends Optional[T] ? Generated<Tables[T][C]> : Tables[T][C] };
};
const sqlite = new Kysely<Database>({
  dialect: { createAdapter: () => new SqliteAdapter(), createDriver: () => new DummyDriver(), createIntrospector: (db) => new SqliteIntrospector(db), createQueryCompiler: () => new SqliteQueryCompiler() },
});
const postgres = new Kysely<Database>({
  dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(), createIntrospector: (db) => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() },
});

/** nativePg: let Kysely write PostgreSQL itself instead of SQLite SQL that sql-pg.js translates */
export function createQueries(exec: Exec, { nativePg = false } = {}): Queries {
  const pg = nativePg && exec.dialect === "pg";
  const db = pg ? postgres : sqlite;
  const compile = (query: Compilable): Statement => {
    const { sql: text, parameters } = query.compile();
    return [text, [...parameters]];
  };
  const all = <Row>(query: Compilable<Row>) => exec.all<Row>(compile(query));
  const run = async (query: Compilable) => (await exec.write([compile(query)]))[0].changes;
  /** One parameter however long the list is: D1 allows 100 parameters per query */
  const inList = <T>(column: Expression<T>, list: NonNullable<T>[]) =>
    pg ? sql<boolean>`${column} = any(${list})` : sql<boolean>`${column} in (select value from json_each(${JSON.stringify(list)}))`;

  const templates = (workspace: string) =>
    db.selectFrom("project_templates").select(["id", "name", "visibility", "statuses_json"]).where("workspace_id", "=", workspace).where("retired_at", "is", null);

  const newDelivery = (row: NewDelivery) =>
    db.insertInto("flow_deliveries")
      .values({ ...row, input: JSON.stringify(row.input), state: "queued", next_at: row.created_at, updated_at: row.created_at })
      .onConflict((oc) => oc.column("id").doNothing());

  return {
    projectIds: (workspace) => all(db.selectFrom("projects").select("id").where("workspace_id", "=", workspace)),

    auditRows(f) {
      let query = db
        .selectFrom("audit_log")
        .select(["seq", "action", "actor_id", "project", "target_id", "at", "detail"])
        .where("workspace_id", "=", f.workspace)
        .where((eb) => eb.or([eb("project", "is", null), inList(eb.ref("project"), f.allowed)]));
      if (f.project !== undefined) query = query.where("project", "=", f.project);
      if (f.action !== undefined) query = query.where("action", "=", f.action);
      if (f.actorId !== undefined) query = query.where("actor_id", "=", f.actorId);
      if (f.from !== undefined) query = query.where("at", ">=", f.from);
      if (f.until !== undefined) query = query.where("at", "<", f.until);
      if (f.before !== undefined) query = query.where("seq", "<", f.before);
      return all(query.orderBy("seq", "desc").limit(f.limit));
    },

    timingCohort(project, since, { actor, flow, type }) {
      let query = db
        .selectFrom("cards as c")
        .leftJoin("card_flows as f", "f.card_seq", "c.seq")
        .select(["c.seq", "c.project", "c.proj_no", "c.title", "c.type", "c.status", "c.created_at", "c.done_at", "c.verified_at", "c.updated_at"])
        .select(["f.flow_id", "f.snapshot", "f.state"])
        .where("c.project", "=", project)
        .where("c.updated_at", ">=", since)
        .where("c.type", "in", ["工作", "阻塞", "決策"]);
      if (flow) query = query.where("f.flow_id", "=", flow);
      if (type) query = query.where("c.type", "=", type);
      if (actor)
        query = query.where(({ exists, selectFrom }) =>
          exists(selectFrom("card_log as l").select("l.id").whereRef("l.card_seq", "=", "c.seq").where("l.via", "=", "認領").where("l.by_id", "=", actor)),
        );
      return all(query.orderBy("c.updated_at", "desc").orderBy("c.seq", "desc"));
    },
    timingLogs: (cards) =>
      all(db.selectFrom("card_log").select(["card_seq", "at", "by_id", "via", "text"]).where((eb) => inList(eb.ref("card_seq"), cards)).orderBy("card_seq").orderBy("id")),
    timingSteps: (cards) =>
      all(db.selectFrom("card_steps").select(["card_seq", "flow_id", "step_id", "status", "at"]).where((eb) => inList(eb.ref("card_seq"), cards)).orderBy("card_seq").orderBy("at")),

    templateList: (workspace) => all(templates(workspace).orderBy("name").orderBy("id")),
    templateFind: async (workspace, id) => (await all(templates(workspace).where("id", "=", id)))[0] ?? null,
    async templateInsert(workspace, row) {
      await run(db.insertInto("project_templates").values({ ...row, workspace_id: workspace }));
    },
    templateUpdate: (workspace, row, set) =>
      run(
        db.updateTable("project_templates").set(set).where("workspace_id", "=", workspace).where("retired_at", "is", null)
          .where("id", "=", row.id).where("name", "=", row.name).where("visibility", "=", row.visibility).where("statuses_json", "=", row.statuses_json),
      ),

    deliveryStatement: (row) => compile(newDelivery(row)),
    async messageWithDeliveries(message, deliveries) {
      await exec.write([compile(db.insertInto("messages").values(message)), ...deliveries.map((row) => compile(newDelivery(row)))]);
    },
    deliveryRecord: (meta, out, state) =>
      run(
        db.insertInto("flow_deliveries")
          .values({ ...meta, state, updated_at: Date.now(), ...result(out) })
          .onConflict((oc) =>
            oc.column("id")
              .doUpdateSet((eb) => ({
                state: eb.ref("excluded.state"), tries: eb.ref("excluded.tries"), updated_at: eb.ref("excluded.updated_at"),
                target_hash: eb.ref("excluded.target_hash"), request: eb.ref("excluded.request"), response: eb.ref("excluded.response"),
                status: eb.ref("excluded.status"), ms: eb.ref("excluded.ms"), error: eb.ref("excluded.error"), replayable: eb.ref("excluded.replayable"),
              }))
              .whereRef("flow_deliveries.tries", "<=", "excluded.tries"),
          ),
      ),
    deliveryClaim: (id, now, retryMs) =>
      run(
        db.updateTable("flow_deliveries")
          .set((eb) => ({ state: "sending", tries: eb("tries", "+", 1), next_at: now + retryMs, updated_at: now }))
          .where("id", "=", id).where("state", "in", ["queued", "sending"]).where("next_at", "<=", now).whereRef("tries", "<", "max_tries"),
      ),
    deliveryFinish: (row, out, card, nextAt) =>
      run(
        db.updateTable("flow_deliveries")
          .set({ state: nextAt ? "queued" : out.ok ? "ok" : "failed", next_at: nextAt, card_key: card, ...(nextAt === null && { input: null }), updated_at: Date.now(), ...result(out) })
          .where("id", "=", row.id).where("state", "=", "sending").where("tries", "=", row.tries),
      ),
    deliveryDue: (now, count) => all(db.selectFrom("flow_deliveries").select("id").where("next_at", "<=", now).orderBy("next_at").limit(count)),
    deliveryGet: async (id) => (await all(db.selectFrom("flow_deliveries").selectAll().where("id", "=", id)))[0] ?? null,
    deliveryExpire: (before) =>
      run(db.deleteFrom("flow_deliveries").where("id", "in", db.selectFrom("flow_deliveries").select("id").where("created_at", "<", before).orderBy("created_at").limit(100))),

    async addCardNote(card, at, by, text) {
      const [note] = await exec.write([compile(db.insertInto("card_log").values({ card_seq: card, at, by_id: by, via: "備註", text }).returning("id"))]);
      return Number(note.rows[0].id);
    },
  };
}
const result = (out: Parameters<Queries["deliveryRecord"]>[1]) => ({
  target_hash: out.targetHash ?? null, request: json(out.request), response: out.response ?? null, status: out.status ?? null,
  ms: out.ms ?? null, error: out.error ?? null, replayable: out.replayable ? 1 : 0,
});
