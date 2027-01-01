// 清掉示範資料：只刪有標記的。示範專案裡如果有你們自己發的訊息或建的卡，專案保留、只刪示範的部分
import { and, asc, eq, ilike, inArray, or } from "drizzle-orm";
import type { Statement } from "../api.ts";
import { saveSetting } from "../app-settings.ts";
import { anyOf, asStatement, type Orm } from "../db/client.ts";
import {
  ai_state,
  app_settings,
  card_attachments,
  card_log,
  card_msgs,
  card_reviews,
  cards,
  decision_resolutions,
  dms,
  doc_folders,
  docs,
  message_recipients,
  messages,
  notifications,
  participants,
  project_events,
  projects,
  review_change_parts,
  review_change_sets,
  suggestions,
} from "../db/schema.ts";
import { parseList, readSetting } from "../access/permission-lists.ts";

/** 示範的訊息和卡片，request_id 用這個開頭 */
export const TAG = "demo:";
export const MARK = "demo_data";
/** 建了什麼，記在 app_settings 的 demo_data */
export interface Mark {
  project: string;
  projectName: string;
  at: string;
  /** 這幾項舊版的標記沒有 */
  extraProjects?: string[];
  people?: string[];
  docs?: string[];
}
export interface DocStorage {
  put(key: string, bytes: Uint8Array): Promise<unknown>;
  delete(key: string): Promise<unknown>;
}
/** 每個專案一份、整個存成一筆的設定：審查、申請加入 */
export type ByProjectSetting = Record<string, unknown>;

interface Deps {
  orm: Orm;
  db: { batch(statements: Statement[]): Promise<unknown> };
  docStorage: DocStorage | null;
}

export function demoClear({ orm, db, docStorage }: Deps) {
  /** 這個專案的示範訊息、卡片，和掛在上面的 */
  function contentOf(project: string) {
    const isDemoMessage = and(
      ilike(messages.request_id, `${TAG}%`),
      eq(messages.project, project),
    );
    const isDemoCard = and(
      ilike(cards.request_id, `${TAG}%`),
      eq(cards.project, project),
    );
    const itsMessages = orm
      .select({ id: messages.id })
      .from(messages)
      .where(isDemoMessage);
    const itsCards = orm
      .select({ seq: cards.seq })
      .from(cards)
      .where(isDemoCard);
    const onMessages = [
      notifications,
      message_recipients,
      decision_resolutions,
    ].map((table) =>
      orm.delete(table).where(inArray(table.message_id, itsMessages)),
    );
    const onCards = [
      card_log,
      suggestions,
      review_change_parts,
      review_change_sets,
      card_reviews,
      card_attachments,
    ].map((table) =>
      orm.delete(table).where(inArray(table.card_seq, itsCards)),
    );
    return [
      ...onMessages,
      orm
        .delete(card_msgs)
        .where(
          or(
            inArray(card_msgs.message_id, itsMessages),
            inArray(card_msgs.card_seq, itsCards),
          ),
        ),
      ...onCards,
      orm.delete(messages).where(isDemoMessage),
      orm.delete(cards).where(isDemoCard),
    ].map(asStatement);
  }
  const attachmentsOf = (ids: string[]) =>
    [
      orm.delete(card_attachments).where(anyOf(card_attachments.doc_id, ids)),
      orm.delete(docs).where(anyOf(docs.id, ids)),
    ].map(asStatement);
  const peopleOf = (ids: string[]) =>
    [
      orm.delete(notifications).where(anyOf(notifications.recipient_id, ids)),
      orm
        .delete(message_recipients)
        .where(anyOf(message_recipients.participant_id, ids)),
      orm.delete(ai_state).where(anyOf(ai_state.participant_id, ids)),
      orm
        .delete(dms)
        .where(or(anyOf(dms.human_id, ids), anyOf(dms.ai_id, ids))),
      orm.delete(participants).where(anyOf(participants.id, ids)),
    ].map(asStatement);

  async function isInUse(project: string) {
    const [messageCount, cardCount] = await Promise.all([
      orm.$count(messages, eq(messages.project, project)),
      orm.$count(cards, eq(cards.project, project)),
    ]);
    return messageCount + cardCount > 0;
  }
  const projectItself = (id: string) =>
    [
      orm.delete(doc_folders).where(eq(doc_folders.project, id)),
      orm.delete(projects).where(eq(projects.id, id)),
      orm.delete(project_events).where(eq(project_events.project_id, id)),
      orm.delete(app_settings).where(
        inArray(
          app_settings.key,
          ["slug", "pcode", "pnomax", "repo"].map((kind) => `${kind}:${id}`),
        ),
      ),
    ].map(asStatement);
  /** 加入過示範專案的人退出來；只剩示範專案的，換到第一個專案 */
  async function leave(gone: string[]) {
    const open = await orm
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.archived, 0))
      .orderBy(asc(projects.created_at), asc(projects.id));
    const first = open.find(({ id }) => !gone.includes(id))?.id ?? "";
    const people = await orm
      .select({ id: participants.id, projects: participants.projects })
      .from(participants);
    return people.flatMap(({ id, projects: joined }) => {
      const list = joined.split(",").filter(Boolean);
      const left = list.filter((project) => !gone.includes(project));
      if (left.length === list.length) return [];
      const next = left.join(",") || first;
      const isIt = eq(participants.id, id);
      return [
        asStatement(
          orm.update(participants).set({ projects: next }).where(isIt),
        ),
      ];
    });
  }
  /** 設定裡拿掉這些專案；本來就沒有的不寫 */
  async function forget(key: string, gone: string[]) {
    const saved = parseList<ByProjectSetting>(await readSetting(orm, key));
    const found = gone.filter((project) => saved[project]);
    if (!found.length) return [];
    for (const project of found) delete saved[project];
    return [asStatement(saveSetting(orm, key, JSON.stringify(saved)))];
  }

  /** 回傳主要的示範專案有沒有留著 */
  return async function clear(mark: Mark) {
    const all = [mark.project, ...(mark.extraProjects ?? [])];
    const itsDocs = mark.docs ?? [];
    for (const id of itsDocs)
      await docStorage?.delete(`docs/${id}`).catch(() => {});
    await db.batch([
      ...all.flatMap(contentOf),
      ...(itsDocs.length ? attachmentsOf(itsDocs) : []),
      ...peopleOf(mark.people ?? []),
    ]);
    const gone: string[] = [];
    for (const project of all)
      if (!(await isInUse(project))) gone.push(project);
    await db.batch([
      ...gone.flatMap(projectItself),
      ...(gone.length ? await leave(gone) : []),
      ...(await forget("join_settings", gone)),
      ...(await forget("review", gone)),
      // 最後才拿掉標記：做到一半停了，還能再清一次
      asStatement(orm.delete(app_settings).where(eq(app_settings.key, MARK))),
    ]);
    return !gone.includes(mark.project);
  };
}
