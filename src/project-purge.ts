// 專案過了復原期限：清掉內容，救不回來。
// 流程、審查、核准、決策用得到的卡片和訊息留著編號（訊息的文字照樣清掉），稽核紀錄不動
import {
  and,
  asc,
  eq,
  exists,
  isNotNull,
  isNull,
  inArray,
  lte,
  notExists,
  sql,
} from "drizzle-orm";
import { alias, type PgColumn } from "drizzle-orm/pg-core";
import { ApiError, type Statement } from "./api.ts";
import { asStatement, type Orm } from "./db/client.ts";
import {
  approvals,
  batch_versions,
  batches,
  card_attachments,
  card_flows,
  card_msgs,
  card_reviews,
  cards,
  dms,
  doc_folders,
  docs,
  join_requests,
  kb_chunks,
  kb_pages,
  messages,
  notifications,
  project_descriptions,
  project_events,
  project_identity_claims,
  project_preferences,
  projects,
  skill_allows,
  skill_installs,
  skill_uses,
  skills,
} from "./db/schema.ts";
import type { Project } from "./project-names.ts";
import type { recovery as messageRecovery } from "./recovery.ts";

/** 每次最多清幾個專案、幾份文件；剩的下一輪再清 */
const PROJECTS_PER_RUN = 15;
const DOCS_PER_RUN = 100;
const DELETED = "已刪除";
/** 整張清掉：只跟這個專案有關，沒有別的地方會用到 */
const OWN_TABLES = [
  kb_chunks,
  kb_pages,
  doc_folders,
  skills,
  skill_uses,
  project_preferences,
  project_descriptions,
  dms,
  join_requests,
];

interface Deps {
  orm: Orm;
  nowIso(): string;
  /** 專案文件的本體；沒設定儲存空間是 null */
  docStorage: { delete(key: string): Promise<unknown> } | null | undefined;
  recovery(): Pick<
    ReturnType<typeof messageRecovery>,
    "together" | "assertEvent" | "event" | "purgeMessages"
  >;
  /** 預設以外的工作區寫入前，要先確認能寫 */
  withWorkspaceWrite<Result>(
    workspace: string,
    work: () => Promise<Result>,
  ): Promise<Result>;
  invalidateProjects(): void;
}

export function projectPurge({
  orm,
  nowIso,
  docStorage,
  recovery,
  withWorkspaceWrite,
  invalidateProjects,
}: Deps) {
  /** 發布批次的內容列到這張卡（卡號最後的數字相同） */
  const listsThisCard = (content: PgColumn) =>
    sql`EXISTS (SELECT 1 FROM json_array_elements_text(${content}::json -> 'cards') AS listed(card)
      WHERE listed.card ILIKE '%-' || ${cards.proj_no}::text)`;
  const one = { found: sql`1` };
  /** 沒有任何紀錄用到的卡片，內容才清掉 */
  function isUnused() {
    const child = alias(cards, "child");
    return and(
      isNull(cards.parent_seq),
      isNull(cards.decision_at),
      notExists(
        orm.select(one).from(child).where(eq(child.parent_seq, cards.seq)),
      ),
      notExists(
        orm
          .select(one)
          .from(batches)
          .where(
            and(
              eq(batches.project, cards.project),
              listsThisCard(batches.content),
            ),
          ),
      ),
      notExists(
        orm
          .select(one)
          .from(batch_versions)
          .innerJoin(batches, eq(batches.id, batch_versions.batch_id))
          .where(
            and(
              eq(batches.project, cards.project),
              listsThisCard(batch_versions.content),
            ),
          ),
      ),
      notExists(
        orm
          .select(one)
          .from(card_msgs)
          .innerJoin(approvals, eq(approvals.message_id, card_msgs.message_id))
          .where(eq(card_msgs.card_seq, cards.seq)),
      ),
      notExists(
        orm
          .select(one)
          .from(card_reviews)
          .where(eq(card_reviews.card_seq, cards.seq)),
      ),
      notExists(
        orm
          .select(one)
          .from(card_flows)
          .where(eq(card_flows.card_seq, cards.seq)),
      ),
    );
  }
  function contentOf(id: string, at: string): Statement[] {
    const attached = orm
      .select(one)
      .from(card_attachments)
      .where(eq(card_attachments.doc_id, docs.id));
    const itsSkills = orm
      .select({ id: skills.id })
      .from(skills)
      .where(eq(skills.project, id));
    const itsDms = orm
      .select({ id: dms.id })
      .from(dms)
      .where(eq(dms.project, id));
    return [
      orm
        .update(cards)
        .set({
          title: DELETED,
          reason: "",
          next: "",
          blocker: "",
          criteria: "",
          question: "",
          recommendation: "",
          options: "",
          impact: "",
          after_next: "",
          decision_note: "",
        })
        .where(and(eq(cards.project, id), isUnused())),
      // 卡片附件的列要留著，卡片才指得到；內容已經刪了
      orm
        .update(docs)
        .set({
          folder_id: null,
          name: DELETED,
          sha256: "",
          size: 0,
          deleted_at: sql`COALESCE(${docs.deleted_at}, ${at})`,
        })
        .where(and(eq(docs.project, id), exists(attached))),
      orm.delete(docs).where(and(eq(docs.project, id), notExists(attached))),
      // 要在技能、私訊刪掉之前
      orm.delete(skill_allows).where(inArray(skill_allows.skill_id, itsSkills)),
      orm
        .delete(skill_installs)
        .where(inArray(skill_installs.skill_id, itsSkills)),
      orm
        .update(notifications)
        .set({ status: "acked", acked_at: at })
        .where(
          and(
            eq(notifications.status, "pending"),
            inArray(notifications.message_id, itsDms),
          ),
        ),
      ...OWN_TABLES.map((table) =>
        orm.delete(table).where(eq(table.project, id)),
      ),
      orm.delete(project_events).where(eq(project_events.project_id, id)),
      orm
        .delete(project_identity_claims)
        .where(eq(project_identity_claims.project_id, id)),
    ].map(asStatement);
  }
  /** 刪文件本體，成功才記下來；儲存空間失敗時下一輪重來。回傳是不是都刪完了 */
  async function removeDocs(id: string, at: string) {
    const remaining = await orm
      .select({ id: docs.id })
      .from(docs)
      .where(and(eq(docs.project, id), isNull(docs.deleted_at)))
      .orderBy(asc(docs.id))
      .limit(DOCS_PER_RUN);
    for (const doc of remaining) {
      if (!docStorage) throw new Error("project document storage unavailable");
      await docStorage.delete(`docs/${doc.id}`);
      await orm
        .update(docs)
        .set({ deleted_at: at })
        .where(and(eq(docs.id, doc.id), isNull(docs.deleted_at)));
    }
    return remaining.length < DOCS_PER_RUN;
  }
  async function isPurged(id: string) {
    const [row] = await orm
      .select({ at: projects.purged_at })
      .from(projects)
      .where(eq(projects.id, id));
    return !!row?.at;
  }
  /** 還沒到期、已經清過、文件還沒刪完都是 false */
  async function purge({ id, workspace_id: workspace, deleted_at }: Project) {
    const at = nowIso();
    if (!deleted_at) return false;
    const isDue = and(
      eq(projects.id, id),
      eq(projects.workspace_id, workspace),
      eq(projects.deleted_at, deleted_at), // 復原後又刪一次的，期限重算
      lte(projects.purge_at, at),
      isNull(projects.purged_at),
    );
    const [due] = await orm
      .select({ id: projects.id })
      .from(projects)
      .where(isDue);
    if (!due || !(await removeDocs(id, at))) return false;

    const { together, assertEvent, event, purgeMessages } = recovery();
    try {
      await together(workspace, [
        // 這段期間被復原了，就整批不算
        assertEvent(
          "EXISTS (SELECT 1 FROM projects WHERE id = ? AND workspace_id = ? AND deleted_at = ? AND purge_at <= ? AND purged_at IS NULL)",
          [id, workspace, deleted_at, at],
          event(null, "project.purge", id, id, {}, at, workspace),
        ),
        asStatement(
          orm
            .update(messages)
            .set({
              deleted_at: sql`COALESCE(${messages.deleted_at}, ${at})`,
              purge_at: at,
            })
            .where(
              and(
                eq(messages.workspace_id, workspace),
                eq(messages.project, id),
                isNull(messages.purged_at),
              ),
            ),
        ),
        ...purgeMessages(workspace, at, "project = ?", [id], false),
        ...contentOf(id, at),
        asStatement(
          orm
            .update(projects)
            .set({ purged_at: at, paused_ais: null })
            .where(isDue),
        ),
      ]);
    } catch (error) {
      const isChanged =
        error instanceof ApiError && error.code === "RECOVERY_CHANGED";
      if (isChanged && (await isPurged(id))) return false; // 別的伺服器清掉了
      throw error;
    }
    invalidateProjects();
    return true;
  }
  /** 失敗只記下來，排程下一輪會再試 */
  const tryPurge = (work: () => Promise<boolean>) =>
    work().catch((error: { code?: string; name?: string }) => {
      console.error("project purge failed:", error.code || error.name);
      return false;
    });

  /** 排程：清到期的專案，回傳清了幾個 */
  async function purgeExpired(includeSecondary: boolean) {
    const expired = await orm
      .select()
      .from(projects)
      .where(
        and(
          isNotNull(projects.deleted_at),
          isNull(projects.purged_at),
          lte(projects.purge_at, nowIso()),
          includeSecondary ? undefined : eq(projects.workspace_id, "default"),
        ),
      )
      .orderBy(asc(projects.purge_at), asc(projects.id))
      .limit(PROJECTS_PER_RUN);
    let count = 0;
    for (const project of expired) {
      const work = () =>
        withWorkspaceWrite(project.workspace_id, () => purge(project));
      if (await tryPurge(work)) count++;
    }
    return count;
  }
  return {
    purgeNow: (project: Project) => tryPurge(() => purge(project)),
    purgeExpired,
  };
}
