// 示範資料要寫進資料庫的列：專案、成員、卡片、訊息、送審紀錄、附件
import { eq, sql } from "drizzle-orm";
import type { Person, Statement } from "./api.ts";
import * as cardState from "./card-state.js";
import { asStatement, type Orm } from "./db/client.ts";
import {
  card_attachments,
  card_log,
  card_msgs,
  card_reviews,
  cards,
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
} from "./db/schema.ts";
import { TAG, type DocStorage } from "./demo-clear.ts";
import type { DemoText } from "./demo-text.ts";

const DAY = 24 * 3600_000;
/** 1x1 透明灰階 PNG 示意圖（不放真實專案圖片或外部檔案） */
const SAMPLE_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

type Insert<Table extends { $inferInsert: object }> = Table["$inferInsert"];
type NewPerson = Pick<
  Insert<typeof participants>,
  "id" | "kind" | "name" | "role" | "role_key" | "owner_id" | "code" | "duties"
> & { projects: string };
export interface NewCard {
  uid: string;
  project: string;
  /** 專案裡的第幾張 */
  no: number;
  title: string;
  status: string;
  type: string;
  owner: string | null;
  waitFor: string | null;
  next: string;
  blocker: string;
  criteria: string;
  at: string;
  updatedAt: string;
  /** 決策卡才有 */
  decision?: DemoText["decision"] & { proposer: string };
}
export interface NewMessage {
  id: string;
  author: string;
  text: string;
  /** 收件人；ask 是要他回覆 */
  to: string;
  ask?: boolean;
  reply?: string;
  at: string;
  card?: NewCard;
  /** 要不要通知收件人 */
  notify?: boolean;
}
interface Deps {
  orm: Orm;
  randId(prefix: string): string;
  newToken(): string;
  /** 沒設定文件區是 null */
  docStorage: DocStorage | null;
  sha256(bytes: Uint8Array): Promise<string>;
}

export function demoRows({ orm, randId, newToken, docStorage, sha256 }: Deps) {
  /** 卡片的編號要存進去才知道 */
  const seqOf = ({ uid }: NewCard) =>
    sql<number>`(${orm.select({ seq: cards.seq }).from(cards).where(eq(cards.uid, uid))})`;

  const projectRows = (
    me: Person,
    id: string,
    name: string,
    at: string,
    text: string,
  ) =>
    [
      orm
        .insert(projects)
        .values({ id, name, archived: 0, created_by: me.id, created_at: at }),
      orm
        .insert(project_events)
        .values({ project_id: id, at, actor_id: me.id, text }),
    ].map(asStatement);
  const personRow = (person: NewPerson, at: string) =>
    asStatement(
      orm.insert(participants).values({
        ...person,
        // AI 顯示「Token 已過期」；人類沒有密碼、沒有裝置，登入碼是沒人拿得到的亂數
        token: `demo_${newToken()}`,
        token_expires_at: 1,
        status: "active",
        created_at: at,
        updated_at: at,
      }),
    );
  function cardRows(card: NewCard, me: Person, by: string, text: DemoText) {
    const { uid, type, status, at, decision } = card;
    const isDone = status === "已完成" || (status === "待確認" && !decision);
    const row = {
      uid,
      type,
      title: card.title,
      owner_id: card.owner,
      status,
      next: card.next,
      blocker: card.blocker,
      wait_for_id: card.waitFor,
      criteria: card.criteria,
      created_by: by,
      request_id: TAG + uid,
      done_by: isDone ? card.owner : null,
      done_at: isDone ? card.updatedAt : null,
      decider_id: decision ? me.id : null,
      proposer_id: decision?.proposer ?? null,
      question: decision?.question ?? "",
      recommendation: decision?.recommendation ?? "",
      options: decision ? JSON.stringify(decision.options) : "",
      impact: decision?.impact ?? "",
      after_next: decision?.afterNext ?? "",
      project: card.project,
      proj_no: card.no,
      created_at: at,
      updated_at: card.updatedAt,
    };
    return [
      cardState.insert(row) as Statement,
      asStatement(
        orm.insert(card_log).values({
          card_seq: seqOf(card),
          at,
          by_id: by,
          via: "API",
          text: text.created(type),
        }),
      ),
    ];
  }
  function messageRows(message: NewMessage, project: string) {
    const { id, to, at, card } = message;
    return [
      orm.insert(messages).values({
        id,
        author_id: message.author,
        text: message.text,
        reply_to: message.reply ?? null,
        request_id: TAG + id,
        reply_from: JSON.stringify(message.ask ? [to] : []),
        project,
        created_at: at,
      }),
      orm
        .insert(message_recipients)
        .values({ message_id: id, participant_id: to }),
      ...(message.notify
        ? [
            orm.insert(notifications).values({
              id: randId("notif"),
              recipient_id: to,
              message_id: id,
              reasons: '["mention"]',
              created_at: at,
            }),
          ]
        : []),
      ...(card
        ? [
            orm
              .insert(card_msgs)
              .values({ card_seq: seqOf(card), message_id: id }),
          ]
        : []),
    ].map(asStatement);
  }
  /** 送審、通過，和這一輪的程式差異 */
  function reviewRows(
    card: NewCard,
    { author, reviewer }: { author: string; reviewer: string },
    commit: { base: string; sha: string },
    said: { note: string; comment: string },
    [askedAt, passedAt]: [string, string],
    text: DemoText,
    now: number,
  ) {
    const { sha } = commit;
    const origin = text.repositories[0].url;
    const round = randId("msg");
    const expires_at = now + 30 * DAY;
    const size = { files: 1, added: 4, removed: 0 };
    const details = {
      note: said.note,
      tests: [{ name: "unit-tests", passed: true }],
      local: true,
      origins: [origin],
      summary: { repositories: [{ origin, ...size, sha }], ...size },
    };
    const shared = {
      card_seq: seqOf(card),
      project: card.project,
      version: sha,
      reviewer_id: reviewer,
      reviewer_kind: "ai",
      is_code: 1,
      message_id: round,
    };
    const manifest = {
      version: sha,
      source: "local",
      contentAllowed: true,
      repositories: [{ origin, ...commit }],
      files: [
        { origin, name: text.changedFile, status: "M", added: 4, removed: 0 },
      ],
      expiresAt: expires_at,
    };
    return [
      orm.insert(card_reviews).values({
        ...shared,
        id: randId("rv"),
        ev: "request",
        actor_id: author,
        tool: "claude",
        model: "claude-sonnet-4-5",
        comment: `\u001e${JSON.stringify(details)}`,
        at: askedAt,
      }),
      orm.insert(card_reviews).values({
        ...shared,
        id: randId("rv"),
        ev: "pass",
        actor_id: reviewer,
        tool: "codex",
        model: "gpt-5-codex",
        comment: said.comment,
        at: passedAt,
      }),
      orm.insert(review_change_sets).values({
        card_seq: seqOf(card),
        round_id: round,
        version: sha,
        manifest: JSON.stringify(manifest),
      }),
      orm.insert(review_change_parts).values({
        card_seq: seqOf(card),
        round_id: round,
        file_index: 0,
        part: 0,
        lines: JSON.stringify(text.changedLines),
        expires_at,
      }),
    ].map(asStatement);
  }
  /** 卡片附件：檔案先存好，再回傳要寫的 */
  async function attachmentRows(
    card: NewCard,
    label: string,
    uploader: string,
    name: string,
    at: string,
  ) {
    const { project } = card;
    const id = randId("doc");
    const root = `card-files:${project}`;
    const folder = sql<string>`'card-files:' || ${seqOf(card)} || ':' || ${project}::text`;
    const bytes = Uint8Array.from(atob(SAMPLE_PNG), (char) =>
      char.charCodeAt(0),
    );
    const sha = await sha256(bytes);
    await docStorage?.put(`docs/${id}`, bytes);
    const made = { created_by: uploader, created_at: at };
    const rows = [
      orm
        .insert(doc_folders)
        .values({ id: root, project, name: "卡片附件", ...made }),
      orm
        .insert(doc_folders)
        .values({ id: folder, project, parent_id: root, name: label, ...made }),
      orm.insert(docs).values({
        id,
        project,
        folder_id: folder,
        name,
        ext: "png",
        mime: "image/png",
        size: bytes.length,
        sha256: sha,
        uploader_id: uploader,
        created_at: at,
        updated_at: at,
        in_kb: 0,
      }),
      orm
        .insert(card_attachments)
        .values({ doc_id: id, card_seq: seqOf(card), human_only: 0 }),
    ].map(asStatement);
    return { id, rows };
  }
  return {
    projectRows,
    personRow,
    cardRows,
    messageRows,
    reviewRows,
    attachmentRows,
  };
}
