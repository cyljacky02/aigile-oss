import type { Db } from "../../../../src/api.ts";
import { compile, inList, q, runner } from "../../group2/query.ts";

export const queries = (db: Db) => {
  const { all, first, run } = runner(db);

  return {
    async searchCards({
      projects,
      status,
      ownerId,
      text,
      updatedAfter,
      limit,
    }: {
      projects: string[];
      status?: string;
      ownerId?: string;
      text?: string;
      updatedAfter?: string;
      limit: number;
    }) {
      let query = q
        .selectFrom("cards as c")
        .leftJoin("participants as o", "o.id", "c.owner_id")
        .leftJoin("projects as p", "p.id", "c.project")
        .select([
          "c.seq",
          "c.title",
          "c.status",
          "o.name as ownerName",
          "p.name as projectName",
        ])
        .where((eb) => inList(eb.ref("c.project"), projects));
      if (status !== undefined) query = query.where("c.status", "=", status);
      if (ownerId !== undefined) query = query.where("c.owner_id", "=", ownerId);
      if (updatedAfter !== undefined)
        query = query.where("c.updated_at", ">", updatedAfter);
      if (text !== undefined) {
        // instr on lower-cased text: a plain substring, so % and _ need no escaping
        const needle = text.toLowerCase();
        query = query.where((eb) =>
          eb.or([
            eb(
              eb.fn<number>("instr", [eb.fn("lower", [eb.ref("c.title")]), eb.val(needle)]),
              ">",
              0,
            ),
            eb(
              eb.fn<number>("instr", [eb.fn("lower", [eb.ref("c.reason")]), eb.val(needle)]),
              ">",
              0,
            ),
          ]),
        );
      }
      return all(
        query.orderBy("c.updated_at", "desc").orderBy("c.seq", "desc").limit(limit),
      );
    },

    async pendingCounts(participantIds: string[]) {
      const rows = await all(
        q
          .selectFrom("notifications as n")
          .innerJoin("messages as m", "m.id", "n.message_id")
          .select((eb) => [
            "n.recipient_id as participantId",
            eb.fn.countAll<number>().as("count"),
          ])
          .where("n.status", "=", "pending")
          .where("m.deleted_at", "is", null)
          .where((eb) => inList(eb.ref("n.recipient_id"), participantIds))
          .groupBy("n.recipient_id")
          .orderBy("n.recipient_id"),
      );
      return rows.map((row) => ({
        participantId: row.participantId,
        count: Number(row.count),
      }));
    },

    async claimInvite(id: string, usedBy: string, now: number) {
      // One conditional UPDATE: only one caller can match "unused", so only one succeeds
      const row = await first(
        q
          .updateTable("invites")
          .set({ used_at: now, used_by: usedBy })
          .where("id", "=", id)
          .where("used_at", "is", null)
          .where("revoked_at", "is", null)
          .where("expires_at", ">", now)
          .returning(["projects", "role"]),
      );
      return row ?? null;
    },

    async projectSummary(project: string) {
      const row = await first(
        q
          .selectFrom("cards")
          .select((eb) => [
            eb.fn.countAll<number>().as("total"),
            eb.fn
              .sum<number>(
                eb.case().when("status", "=", "已完成").then(1).else(0).end(),
              )
              .as("done"),
            eb.fn
              .sum<number>(
                eb.case().when("owner_id", "is", null).then(1).else(0).end(),
              )
              .as("unowned"),
            eb.fn.max<string>("updated_at").as("lastActivity"),
          ])
          .where("project", "=", project),
      );
      return {
        total: Number(row?.total ?? 0),
        done: Number(row?.done ?? 0),
        unowned: Number(row?.unowned ?? 0),
        lastActivity: row?.lastActivity ?? null,
      };
    },

    async renameTemplate({
      id,
      workspace,
      from,
      to,
      actor,
      at,
    }: {
      id: string;
      workspace: string;
      from: string;
      to: string;
      actor: string;
      at: string;
    }) {
      // Audit first: its WHERE reads the name before the rename; both statements share one batch transaction
      const audit = q
        .insertInto("audit_log")
        .columns(["workspace_id", "project", "actor_id", "action", "target_id", "detail", "at"])
        .expression(
          q
            .selectFrom("project_templates")
            .select((eb) => [
              eb.val(workspace).as("workspace_id"),
              eb.val(null).as("project"),
              eb.val(actor).as("actor_id"),
              eb.val("template.rename").as("action"),
              eb.val(id).as("target_id"),
              eb.val(JSON.stringify({ from, to })).as("detail"),
              eb.val(at).as("at"),
            ])
            .where("id", "=", id)
            .where("workspace_id", "=", workspace)
            .where("name", "=", from)
            .where("retired_at", "is", null),
        );
      const rename = q
        .updateTable("project_templates")
        .set({ name: to })
        .where("id", "=", id)
        .where("workspace_id", "=", workspace)
        .where("name", "=", from)
        .where("retired_at", "is", null);
      const changes = await db.batch([compile(audit), compile(rename)]);
      return (changes.at(-1) ?? 0) > 0;
    },

    async topAuthors(workspace: string, since: string, limit: number) {
      const rows = await all(
        q
          .selectFrom("messages as m")
          .innerJoin("participants as p", "p.id", "m.author_id")
          .select((eb) => [
            "m.author_id as participantId",
            "p.name",
            eb.fn.countAll<number>().as("messages"),
            eb.fn.max<string>("m.created_at").as("lastAt"),
          ])
          .where("m.workspace_id", "=", workspace)
          .where("m.created_at", ">=", since)
          .where("m.deleted_at", "is", null)
          .where("p.kind", "<>", "system")
          .groupBy(["m.author_id", "p.name"])
          .orderBy((eb) => eb.fn.countAll(), "desc")
          .orderBy("m.author_id")
          .limit(limit),
      );
      return rows.map((row) => ({
        participantId: row.participantId,
        name: row.name,
        messages: Number(row.messages),
        lastAt: row.lastAt,
      }));
    },

    async saveNote({
      cardSeq,
      by,
      text,
      at,
    }: {
      cardSeq: number;
      by: string;
      text: string;
      at: string;
    }) {
      // Sequential on purpose: the log row's id is needed back, and db.batch only returns change counts
      const log = await first(
        q
          .insertInto("card_log")
          .values({ card_seq: cardSeq, at, by_id: by, via: "備註", text })
          .returning("id"),
      );
      const card = await first(
        q
          .updateTable("cards")
          .set((eb) => ({ version: eb("version", "+", 1), updated_at: at }))
          .where("seq", "=", cardSeq)
          .returning("version"),
      );
      if (!log || !card) throw new Error("saveNote: log or card row missing");
      return { id: log.id, version: card.version };
    },

    async purgeNotices(before: number, limit: number) {
      const { changes } = await run(
        q
          .deleteFrom("account_notices")
          .where(
            "id",
            "in",
            q
              .selectFrom("account_notices")
              .select("id")
              .where("read_at", "is not", null)
              .where("read_at", "<", before)
              .orderBy("read_at")
              .limit(limit),
          ),
      );
      return changes;
    },
  };
};
