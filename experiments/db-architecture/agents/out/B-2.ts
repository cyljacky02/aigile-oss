import type { Db } from "../../../../src/api.ts";
import { compile, inList, q, runner } from "../../group2/query.ts";

interface CardSearch {
  projects: string[];
  status?: string;
  ownerId?: string;
  text?: string;
  /** Only cards updated later than this */
  updatedAfter?: string;
  limit: number;
}
interface TemplateRename {
  id: string;
  workspace: string;
  from: string;
  to: string;
  actor: string;
  at: string;
}
interface Note {
  cardSeq: number;
  by: string;
  text: string;
  at: string;
}

/** Same rule as lower() in SQLite: only A to Z change */
const lowerAscii = (text: string) => text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

export const queries = (db: Db) => {
  const { all, first, run } = runner(db);

  return {
    async searchCards({ projects, status, ownerId, text, updatedAfter, limit }: CardSearch) {
      let query = q.selectFrom("cards as c").innerJoin("projects as p", "p.id", "c.project").leftJoin("participants as o", "o.id", "c.owner_id")
        .select(["c.seq", "c.title", "c.status", "o.name as ownerName", "p.name as projectName"])
        .where((eb) => inList(eb.ref("c.project"), projects));
      if (status !== undefined) query = query.where("c.status", "=", status);
      if (ownerId !== undefined) query = query.where("c.owner_id", "=", ownerId);
      if (updatedAfter !== undefined) query = query.where("c.updated_at", ">", updatedAfter);
      if (text !== undefined) {
        // instr, not LIKE: no wildcards to escape, and D1 refuses LIKE patterns over 50 bytes
        const needle = lowerAscii(text);
        query = query.where((eb) =>
          eb.or([
            eb(eb.fn<number>("instr", [eb.fn<string>("lower", ["c.title"]), eb.val(needle)]), ">", 0),
            eb(eb.fn<number>("instr", [eb.fn<string>("lower", ["c.reason"]), eb.val(needle)]), ">", 0),
          ]),
        );
      }
      return all(query.orderBy("c.updated_at", "desc").orderBy("c.seq", "desc").limit(limit));
    },

    async pendingCounts(participantIds: string[]) {
      return all(
        q.selectFrom("notifications as n").innerJoin("messages as m", "m.id", "n.message_id")
          .select((eb) => ["n.recipient_id as participantId", eb.fn.countAll<number>().as("count")])
          .where((eb) => inList(eb.ref("n.recipient_id"), participantIds))
          .where("n.status", "=", "pending").where("m.deleted_at", "is", null)
          .groupBy("n.recipient_id").orderBy("n.recipient_id"),
      );
    },

    /** One UPDATE checks and claims, so only one of two simultaneous calls gets the row */
    async claimInvite(id: string, usedBy: string, now: number) {
      return first(
        q.updateTable("invites").set({ used_at: now, used_by: usedBy })
          .where("id", "=", id).where("used_at", "is", null).where("revoked_at", "is", null).where("expires_at", ">", now)
          .returning(["projects", "role"]),
      );
    },

    async projectSummary(project: string) {
      const row = await first(
        q.selectFrom("cards").where("project", "=", project)
          .select((eb) => [
            eb.fn.countAll<number>().as("total"),
            eb.fn.countAll<number>().filterWhere("status", "=", "已完成").as("done"),
            eb.fn.countAll<number>().filterWhere("owner_id", "is", null).as("unowned"),
            eb.fn.max<string | null>("updated_at").as("lastActivity"),
          ]),
      );
      return row!; // without GROUP BY there is always exactly one row
    },

    async renameTemplate({ id, workspace, from, to, actor, at }: TemplateRename) {
      const [, , renamed] = await db.batch([
        // Changes nothing, but locks the row on PostgreSQL so that the next two statements see the same name
        compile(q.updateTable("project_templates").set((eb) => ({ name: eb.ref("name") })).where("id", "=", id).where("workspace_id", "=", workspace)),
        compile(
          q.insertInto("audit_log").columns(["workspace_id", "actor_id", "action", "target_id", "detail", "at"])
            .expression(
              q.selectFrom("project_templates")
                .where("id", "=", id).where("workspace_id", "=", workspace).where("name", "=", from).where("retired_at", "is", null)
                .select((eb) => [
                  "workspace_id",
                  eb.val(actor).as("actor_id"),
                  eb.val("template.rename").as("action"),
                  "id",
                  eb.val(JSON.stringify({ from, to })).as("detail"),
                  eb.val(at).as("at"),
                ]),
            ),
        ),
        compile(
          q.updateTable("project_templates").set({ name: to })
            .where("id", "=", id).where("workspace_id", "=", workspace).where("name", "=", from).where("retired_at", "is", null),
        ),
      ]);
      return Number(renamed) > 0;
    },

    async topAuthors(workspace: string, since: string, limit: number) {
      return all(
        q.selectFrom("messages as m").innerJoin("participants as p", "p.id", "m.author_id")
          .select((eb) => ["p.id as participantId", "p.name", eb.fn.countAll<number>().as("messages"), eb.fn.max<string>("m.created_at").as("lastAt")])
          .where("m.workspace_id", "=", workspace).where("m.created_at", ">=", since).where("m.deleted_at", "is", null)
          .where("p.kind", "in", ["human", "ai"])
          .groupBy(["p.id", "p.name"]).orderBy("messages", "desc").orderBy("p.id").limit(limit),
      );
    },

    async saveNote({ cardSeq, by, text, at }: Note) {
      // Selecting from cards means a missing card gets no log row
      const log = await first(
        q.insertInto("card_log").columns(["card_seq", "at", "by_id", "via", "text"])
          .expression(
            q.selectFrom("cards").where("seq", "=", cardSeq)
              .select((eb) => ["seq", eb.val(at).as("at"), eb.val(by).as("by_id"), eb.val("備註").as("via"), eb.val(text).as("text")]),
          )
          .returning("id"),
      );
      const card = await first(
        q.updateTable("cards").set((eb) => ({ version: eb("version", "+", 1), updated_at: at })).where("seq", "=", cardSeq).returning("version"),
      );
      if (!log || !card) throw new Error(`Card ${cardSeq} does not exist`);
      return { id: log.id, version: card.version };
    },

    async purgeNotices(before: number, limit: number) {
      const { changes } = await run(
        q.deleteFrom("account_notices").where("id", "in",
          q.selectFrom("account_notices").select("id").where("read_at", "<", before).orderBy("read_at").orderBy("id").limit(limit)),
      );
      return changes;
    },
  };
};
