import { sql, type SqlBool } from "kysely";
import type { Db } from "../../../../src/api.ts";
import { compile, inList, q, runner } from "../../group2/query.ts";

export const queries = (db: Db) => {
  const { all, first, run } = runner(db);

  return {
    /** Cards in the given projects, newest first. Filters that are left out do not apply. */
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
      if (text !== undefined) {
        // LIKE with "!" as the escape character, so % and _ match literally; both sides lowercased
        const pattern = `%${text.replace(/[!%_]/g, "!$&")}%`;
        const like = (column: string) =>
          sql<SqlBool>`lower(${sql.ref(column)}) like lower(${pattern}) escape '!'`;
        query = query.where((eb) => eb.or([like("c.title"), like("c.reason")]));
      }
      if (updatedAfter !== undefined)
        query = query.where("c.updated_at", ">", updatedAfter);

      return all(
        query.orderBy("c.updated_at", "desc").orderBy("c.seq", "desc").limit(limit),
      );
    },

    /** Pending notifications per person whose message still exists and is not deleted. */
    async pendingCounts(participantIds: string[]) {
      return all(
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
          .orderBy("participantId"),
      );
    },

    /** Atomic: the conditional UPDATE is one statement, so only one caller can claim it. */
    async claimInvite(id: string, usedBy: string, now: number) {
      return first(
        q
          .updateTable("invites")
          .set({ used_at: now, used_by: usedBy })
          .where("id", "=", id)
          .where("used_at", "is", null)
          .where("revoked_at", "is", null)
          .where("expires_at", ">", now)
          .returning(["projects", "role"]),
      );
    },

    /** Counts are numbers (0 for an empty project); lastActivity is null when there are no cards. */
    async projectSummary(project: string) {
      const row = await first(
        q
          .selectFrom("cards")
          .where("project", "=", project)
          .select((eb) => [
            eb.fn.countAll<number>().as("total"),
            eb.fn
              .count<number>(eb.case().when("status", "=", "已完成").then(1).end())
              .as("done"),
            eb.fn
              .count<number>(eb.case().when("owner_id", "is", null).then(1).end())
              .as("unowned"),
            eb.fn.max<string | null>("updated_at").as("lastActivity"),
          ]),
      );
      return {
        total: Number(row?.total ?? 0),
        done: Number(row?.done ?? 0),
        unowned: Number(row?.unowned ?? 0),
        lastActivity: row?.lastActivity ?? null,
      };
    },

    /**
     * Renames an active template if its name is still `from`, and writes one audit row in the
     * same transaction. The audit insert runs first, with the same predicate as the UPDATE, so
     * it sees the pre-rename state; when nothing matches it inserts zero rows.
     */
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
      const [, renamed] = await db.batch([
        compile(
          q
            .insertInto("audit_log")
            .columns(["workspace_id", "actor_id", "action", "target_id", "detail", "at"])
            .expression(
              q
                .selectFrom("project_templates")
                .where("id", "=", id)
                .where("workspace_id", "=", workspace)
                .where("name", "=", from)
                .where("retired_at", "is", null)
                .select((eb) => [
                  eb.val(workspace).as("workspace_id"),
                  eb.val(actor).as("actor_id"),
                  eb.val("template.rename").as("action"),
                  eb.val(id).as("target_id"),
                  eb.val(JSON.stringify({ from, to })).as("detail"),
                  eb.val(at).as("at"),
                ]),
            ),
        ),
        compile(
          q
            .updateTable("project_templates")
            .set({ name: to })
            .where("id", "=", id)
            .where("workspace_id", "=", workspace)
            .where("name", "=", from)
            .where("retired_at", "is", null),
        ),
      ]);
      return Number(renamed) > 0;
    },

    /** Non-system people and AIs with the most live messages since `since`; ties by participantId. */
    async topAuthors(workspace: string, since: string, limit: number) {
      return all(
        q
          .selectFrom("messages as m")
          .innerJoin("participants as p", "p.id", "m.author_id")
          .select((eb) => [
            "m.author_id as participantId",
            "p.name as name",
            eb.fn.countAll<number>().as("messages"),
            eb.fn.max<string>("m.created_at").as("lastAt"),
          ])
          .where("m.workspace_id", "=", workspace)
          .where("m.created_at", ">=", since)
          .where("m.deleted_at", "is", null)
          .where("p.kind", "<>", "system")
          .groupBy(["m.author_id", "p.name"])
          .orderBy("messages", "desc")
          .orderBy("participantId")
          .limit(limit),
      );
    },

    /** Writes the log row first, then bumps the card version; returns both new values. */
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
      const exists = await first(
        q.selectFrom("cards").select("seq").where("seq", "=", cardSeq),
      );
      if (!exists) throw new Error(`card ${cardSeq} not found`);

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
      if (!log || !card) throw new Error(`card ${cardSeq} note failed`);
      return { id: log.id, version: card.version };
    },

    /** Deletes the oldest account notices read before `before` (ms), at most `limit`. */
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
              .orderBy("id")
              .limit(limit),
          ),
      );
      return Number(changes);
    },
  };
};
