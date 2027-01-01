// 單張卡片：內容、關聯、附件、紀錄、流程進度、審查
import { and, asc, desc, eq, inArray, isNull, like, sql } from "drizzle-orm";
import { Hono, type Context } from "hono";
import type { ApiEnv, People, Person, RequestScope } from "../api.ts";
import type { cardActions } from "./card-actions.ts";
import { waitingHint, type cardLinks } from "./card-links.ts";
import type { cardParents } from "./card-parents.ts";
import type { cardReleases } from "./card-releases.ts";
import type { CardTools } from "./card-tools.ts";
import {
  DECISION,
  isClosed,
  latestOf,
  legacyKey,
  NOTE,
  type Card,
  type CardViews,
} from "./card-view.ts";
import type { Orm } from "../db/client.ts";
import {
  card_attachments,
  card_log,
  card_msgs,
  cards,
  docs,
} from "../db/schema.ts";
import { downloadUrl } from "../knowledge/kb-index.ts";
import type { projectBoard } from "./project-board.ts";
import { isBrief, slimCard } from "../mcp/slim.ts";

const MAX_LOG = 200;
/** card_log.via 裡另外顯示的，不列在紀錄 */
const HANDOVER = "交接";
const RECORD = "紀錄";
const HANDOVER_FIELDS = ["progress", "changes", "nextStep", "caution", "note"];

/** 同一次讀取裡，流程與審查共用查好的流程設定 */
type Scope = Partial<RequestScope> & {
  cardWorkflowDefinitions?: Map<string, unknown>;
};
type LogEntry = typeof card_log.$inferSelect;
interface Deps {
  orm: Orm;
  /** 卡號：卡片的 API 都先過這關 */
  guard(c: Context<ApiEnv>): Promise<void>;
  maybeArchive(ctx: Scope): Promise<void>;
  peopleMap(ctx: Scope): Promise<People>;
  projectsOf(person: Person): string[];
  claimsOf(
    seqs: number[],
  ): Promise<Map<number, { by: string; at: string } | null>>;
  /** 卡片的流程；讀的時候可能順便更新卡片狀態 */
  workflowOf(
    card: Card,
    ctx: Scope,
    me: Person,
  ): Promise<(object & { flowV2?: { state?: object } }) | null>;
  reviewOf(card: Card, ctx: Scope): Promise<object | null>;
  /** 只上傳、沒送審的程式比較 */
  uploadsOf(card: Card, ctx: Scope): Promise<object[]>;
  tools: Pick<CardTools, "load">;
  views: CardViews;
  board: Pick<ReturnType<typeof projectBoard>, "cardFields">;
  links: Pick<ReturnType<typeof cardLinks>, "linksOf">;
  parents: Pick<ReturnType<typeof cardParents>, "detail">;
  releases: Pick<ReturnType<typeof cardReleases>, "detail">;
  actions: Pick<ReturnType<typeof cardActions>, "notesOf" | "noteView">;
}

export function cardDetail({
  orm,
  guard,
  maybeArchive,
  peopleMap,
  projectsOf,
  claimsOf,
  workflowOf,
  reviewOf,
  uploadsOf,
  tools,
  views,
  board,
  links,
  parents,
  releases,
  actions,
}: Deps) {
  /** 整理到這張卡的人類紀錄 */
  async function mergedFrom(card: Card) {
    const texts = [legacyKey(card.seq), views.keyOf(card)].map(
      (key) => `已整理到 ${key}`,
    );
    const rows = await orm
      .select()
      .from(cards)
      .where(
        and(
          eq(cards.type, NOTE),
          inArray(
            cards.seq,
            orm
              .select({ seq: card_log.card_seq })
              .from(card_log)
              .where(
                and(
                  inArray(card_log.text, texts),
                  like(card_log.text, "已整理到 %"), // 跟 idx_card_log_merged 的條件一樣才用得到那個索引
                ),
              ),
          ),
        ),
      )
      .orderBy(asc(cards.seq));
    return rows.map(views.keyOf);
  }
  async function attachmentsOf(card: Card, me: Person, people: People) {
    const rows = await orm
      .select({ doc: docs, noteId: card_attachments.note_id })
      .from(card_attachments)
      .innerJoin(docs, eq(docs.id, card_attachments.doc_id))
      .where(
        and(
          eq(card_attachments.card_seq, card.seq),
          eq(docs.project, card.project ?? ""),
          isNull(docs.deleted_at),
          me.kind === "human" ? undefined : eq(card_attachments.human_only, 0),
        ),
      )
      .orderBy(asc(docs.created_at), asc(docs.id));
    return rows.map(({ doc, noteId }) => ({
      docId: doc.id,
      name: doc.name,
      ext: doc.ext,
      size: doc.size,
      createdAt: doc.created_at,
      uploader: views.personRef(people, doc.uploader_id),
      noteId,
      downloadUrl: downloadUrl(doc),
    }));
  }
  /** 最近一次結構化交接 */
  function handoverIn(log: LogEntry[], people: People) {
    const last = log.find(({ via }) => via === HANDOVER);
    if (!last) return {};
    let saved: Record<string, string> = {};
    try {
      saved = JSON.parse(last.text);
    } catch {
      // 舊紀錄可能不是 JSON，只顯示誰、什麼時候
    }
    return {
      handover: {
        from: views.personRef(people, last.by_id),
        to: views.personRef(people, saved.to),
        at: last.at,
        ...Object.fromEntries(
          HANDOVER_FIELDS.flatMap((name) =>
            saved[name] ? [[name, saved[name]]] : [],
          ),
        ),
      },
    };
  }

  async function detail(ctx: Scope, me: Person, id: string) {
    ctx.cardWorkflowDefinitions = new Map();
    await maybeArchive(ctx);
    const card = await tools.load(id, me);
    const { seq, type } = card;
    const people = await peopleMap(ctx);
    const isMember = projectsOf(me).includes(card.project ?? "");
    const isNote = type === NOTE;
    // 互不相關的讀取一起送。流程可能順便更新卡片，跟狀態有關的等它做完再讀
    const [workflow, uploads, attachments, notes, sources, merged] =
      await Promise.all([
        workflowOf(card, ctx, me),
        uploadsOf(card, ctx),
        isMember && (!isNote || me.kind === "human")
          ? attachmentsOf(card, me, people)
          : [],
        type === DECISION ? [] : actions.notesOf(seq),
        isNote ? [] : mergedFrom(card),
        views.mergedInto([card]),
      ]);
    const [
      log,
      linked,
      talks,
      claims,
      stale,
      groups,
      reports,
      review,
      fields,
      family,
      release,
    ] = await Promise.all([
      orm
        .select()
        .from(card_log)
        .where(eq(card_log.card_seq, seq))
        .orderBy(desc(card_log.id))
        .limit(MAX_LOG),
      orm
        .select({ id: card_msgs.message_id })
        .from(card_msgs)
        .where(eq(card_msgs.card_seq, seq))
        .orderBy(asc(sql`${card_msgs}.rowid`)),
      views.lastTalk([seq]),
      isClosed(card) || type === DECISION ? null : claimsOf([seq]),
      views.staleHints(),
      isNote ? null : links.linksOf(card, me, people),
      views.reportsOf([card]),
      reviewOf(card, ctx),
      board.cardFields([card]),
      isMember ? parents.detail(card, people) : {},
      isMember ? releases.detail(card) : {},
    ]);
    const claim = claims?.get(seq);
    const waiting = groups && waitingHint(card, groups);
    const report = reports.get(seq);
    const template = log
      .map(({ text }) => /用「([^」]+)」建立/.exec(text)?.[1])
      .find(Boolean);
    const shown = {
      ...views.view(card, people, merged.get(seq)),
      ...views.staleHintOf(card, stale),
      ...fields.get(seq),
    };
    const flow = workflow?.flowV2?.state;
    const { cardId, title, status, owner, ...rest } = shown;
    return {
      // 正在做的人與最近一次交接放最前面，下一位讀卡最先看到
      cardId,
      title,
      status,
      owner,
      ...(template ? { template } : {}),
      ...(claim ? { claim: views.markOf(people, claim.by, claim.at) } : {}),
      ...handoverIn(log, people),
      ...(waiting ? { waitingHint: waiting } : {}),
      ...(groups ? { links: groups } : {}),
      ...family,
      ...release,
      attachments,
      ...rest,
      lastActivityAt: latestOf(
        card.updated_at,
        talks.get(seq)?.at,
        shown.staleHint?.latestMessageAt,
      ),
      messageIds: linked.map((message) => message.id),
      ...(report ? { report } : {}),
      log: log
        .filter(({ via }) => via !== RECORD && via !== HANDOVER)
        .map(({ at, by_id, via, text }) => ({
          at,
          by: views.authorRef(people, by_id),
          via,
          text,
        })),
      ...(type === DECISION
        ? {}
        : {
            notes: notes.map((note) => actions.noteView(people, note)),
          }),
      ...(sources.length ? { mergedFrom: sources } : {}),
      ...(review ? { review } : {}),
      ...(uploads.length ? { changeUploads: uploads } : {}),
      workflow: workflow || { flowId: null, note: "這張卡沒有套流程" },
      ...(flow ? { flow } : {}),
    };
  }

  const routes = new Hono<ApiEnv>().get("/api/cards/:id", async (c) => {
    await guard(c);
    const body = await detail(c.get("ctx"), c.get("me"), c.req.param("id"));
    return c.json(isBrief(new URL(c.req.url)) ? slimCard(body) : body);
  });
  return { routes };
}
