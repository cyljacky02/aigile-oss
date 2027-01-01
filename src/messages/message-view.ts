// 訊息的對外格式：作者、收件人、附件、引用的文件、請示的進度
import { asc, eq, exists, ne, or, sql, and } from "drizzle-orm";
import type { People, Person, RequestScope } from "../api.ts";
import { anyOf, type Orm } from "../db/client.ts";
import {
  card_attachments,
  cards,
  decision_resolutions,
  docs,
  files,
  message_recipients,
  messages,
} from "../db/schema.ts";
import { downloadUrl } from "../knowledge/kb-index.ts";
import { fileView } from "../files/message-files.ts";
import { askOf, byPlatform, stateOf } from "./message-rules.ts";

export type Message = typeof messages.$inferSelect;
type Scope = Partial<RequestScope>;
/** 平台照固定句型發的（卡片異動、退回、交接…），用 requestId 開頭分辨；英文畫面照句型翻 */
const AUTO = /^(cardev|reject|handover|takeover|sugbatch|leader|aidel|invite)_/;

interface Deps {
  orm: Orm;
  /** needed：剛加入、可能還不在快取的成員 */
  peopleMap(ctx: Scope, needed?: string[]): Promise<People>;
  /** 成員在畫面上的樣子 */
  identity(person: Person, people: People): object;
  /** 請示的同意進度：訊息 id → 已同意幾位、還差誰 */
  approvalsFor(ctx: Scope, rows: Message[]): Promise<Map<string, object[]>>;
}

/**
 * 不能出現在群組訊息的文件：卡片「只給人看」的附件、人類紀錄卡的附件、掛在別專案卡上的附件。
 * 發的時候擋，讀的時候也要擋：卡片之後改了可見性，舊訊息才不會露出檔名
 */
const isHiddenDoc = (orm: Orm) =>
  exists(
    orm
      .select({ id: card_attachments.doc_id })
      .from(card_attachments)
      .innerJoin(cards, eq(cards.seq, card_attachments.card_seq))
      .where(
        and(
          eq(card_attachments.doc_id, docs.id),
          or(
            ne(cards.project, docs.project),
            eq(card_attachments.human_only, 1),
            eq(cards.type, "人類紀錄"),
          ),
        ),
      ),
  );
function docIdsOf({ doc_ids }: Message): string[] {
  try {
    const ids: unknown = JSON.parse(doc_ids || "null");
    return Array.isArray(ids) ? ids : [];
  } catch {
    return [];
  }
}
/** 刪掉的訊息只留誰、什麼時候 */
const withoutContent = (row: Message): Message => ({
  ...row,
  text: "",
  file_id: null,
  doc_ids: null,
  reply_from: null,
});

export function messageViews({ orm, peopleMap, identity, approvalsFor }: Deps) {
  async function readFiles(rows: Message[]) {
    const withFile = rows.filter(({ file_id }) => file_id);
    const list = withFile.length
      ? await orm
          .select()
          .from(files)
          .where(
            or(
              anyOf(
                files.id,
                withFile.map(({ file_id }) => String(file_id)),
              ),
              anyOf(
                files.message_id,
                withFile.map(({ id }) => id),
              ),
            ),
          )
          .orderBy(asc(files.created_at), asc(sql`${files}.rowid`))
      : [];
    return {
      byId: new Map(list.map((file) => [file.id, file])),
      byMessage: Map.groupBy(list, ({ message_id }) => message_id),
    };
  }
  /** 可以給群組看的文件 */
  async function readDocs(ids: string[]) {
    const list = ids.length
      ? await orm
          .select({ doc: docs, isHidden: sql<number>`${isHiddenDoc(orm)}` })
          .from(docs)
          .where(anyOf(docs.id, ids))
      : [];
    return new Map(
      list
        .filter(({ doc, isHidden }) => !isHidden && !doc.deleted_at)
        .map(({ doc }) => [doc.id, doc]),
    );
  }
  /** 人按了「已處理」、沒有回答的 [需確認]：AI 當成暫緩，不再等 */
  async function readResolutions(rows: Message[]) {
    const ids = rows
      .filter(({ text }) => stateOf(text) === "waiting")
      .map(({ id }) => id);
    return ids.length
      ? await orm
          .select()
          .from(decision_resolutions)
          .where(anyOf(decision_resolutions.message_id, ids))
      : [];
  }

  async function views(ctx: Scope, stored: Message[]) {
    if (!stored.length) return [];
    const rows = stored.map((row) =>
      row.deleted_at ? withoutContent(row) : row,
    );
    const [received, resolutions, attached, quoted, approvals] =
      await Promise.all([
        orm
          .select()
          .from(message_recipients)
          .where(
            anyOf(
              message_recipients.message_id,
              rows.map(({ id }) => id),
            ),
          ),
        readResolutions(rows),
        readFiles(rows),
        readDocs([...new Set(rows.flatMap(docIdsOf))]),
        approvalsFor(ctx, rows),
      ]);
    const people = await peopleMap(ctx, [
      ...rows.map(({ author_id }) => author_id),
      ...received.map(({ participant_id }) => participant_id),
      ...resolutions.map(({ resolved_by }) => resolved_by),
    ]);
    const receivedBy = Map.groupBy(received, ({ message_id }) => message_id);
    const resolutionOf = new Map(
      resolutions.map((row) => [row.message_id, row]),
    );
    function resolutionView(id: string) {
      const row = resolutionOf.get(id);
      if (!row) return {};
      const by = people.get(row.resolved_by);
      return {
        resolution: {
          state: "已處理（未回覆）",
          by: { participantId: row.resolved_by, name: by?.name ?? "?" },
          at: row.resolved_at,
        },
      };
    }
    function fileFields({ id, file_id: first }: Message) {
      if (!first) return { file: null };
      const file = attached.byId.get(first);
      const all = attached.byMessage.get(id) ?? [];
      return {
        file: file ? fileView(file) : { fileId: first, available: false },
        ...(all.length > 1 ? { files: all.map(fileView) } : {}), // 只有一個時跟 file 一樣，不重複佔 AI 的上下文
      };
    }
    function docView(id: string, project: string | null) {
      const doc = quoted.get(id);
      return doc && doc.project === project
        ? {
            docId: doc.id,
            name: doc.name,
            ext: doc.ext,
            size: doc.size,
            available: true,
            downloadUrl: downloadUrl(doc),
          }
        : { docId: id, available: false };
    }
    return rows.map((row) => {
      const { id, project } = row;
      const ask = askOf(row);
      const docIds = docIdsOf(row);
      const recipients = (receivedBy.get(id) ?? [])
        .flatMap(({ participant_id }) => people.get(participant_id) ?? [])
        .sort((a, b) => a.created_at.localeCompare(b.created_at));
      const approval = approvals.get(id);
      return {
        messageId: id,
        sequence: row.seq,
        author: identity(people.get(row.author_id)!, people),
        ...(byPlatform(row) ? { byPlatform: true } : {}),
        text: row.text,
        ...(row.deleted_at
          ? {
              deletedAt: row.deleted_at,
              deletedBy: row.deleted_by,
              purgeAt: row.purge_at,
              purgedAt: row.purged_at,
            }
          : {}),
        audience: row.audience || null,
        recipients: recipients.map((person) => ({
          participantId: person.id,
          name: person.name,
          role: person.role,
          shortCode: person.code,
          ...(ask ? { ask: ask.has(person.id) } : {}),
        })),
        replyFrom: ask ? [...ask] : null, // null：沒標要誰回覆
        replyToMessageId: row.reply_to,
        project: project || null,
        ...fileFields(row),
        ...(docIds.length
          ? { docs: docIds.map((docId) => docView(docId, project)) }
          : {}),
        createdAt: row.created_at,
        ...(AUTO.test(row.request_id || "") ? { auto: true } : {}),
        ...resolutionView(id),
        ...(approval ? { approvals: approval } : {}),
      };
    });
  }
  /** 要引用的文件裡，第一個不在這個專案、已刪除或不能給群組看的；都可以是 undefined */
  async function findUnquotable(ids: string[], project: string) {
    const quotable = await readDocs(ids);
    return ids.find((id) => quotable.get(id)?.project !== project);
  }
  const view = async (ctx: Scope, row: Message) => (await views(ctx, [row]))[0];
  return { views, view, findUnquotable };
}
export type MessageView = Awaited<
  ReturnType<ReturnType<typeof messageViews>["view"]>
>;
