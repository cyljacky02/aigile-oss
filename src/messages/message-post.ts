// POST /api/messages：成員發訊息。帶 cardId 時掛到卡片，[接單]／[進度] 順便認領、開工
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  type ApiEnv,
  type Db,
  type People,
  type Person,
  type ReadJson,
  type RequestScope,
  type Viewer,
} from "../api.ts";
import type { cardLinks } from "../cards/card-links.ts";
import * as cardState from "../cards/card-state.ts";
import { viaOf } from "../cards/card-store.ts";
import { CLAIM_LOG, claimsOf } from "../cards/card-team.ts";
import { DECISION, isClosed, NOTE, type Card } from "../cards/card-view.ts";
import type { Orm } from "../db/client.ts";
import { card_log, card_msgs, cards, messages } from "../db/schema.ts";
import type { MessageAccess } from "../access/message-access.ts";
import type { messageFiles } from "../files/message-files.ts";
import { stateOf } from "./message-rules.ts";
import { readDocIds, type SendMessage } from "./message-send.ts";
import type { Message, MessageView } from "./message-view.ts";
import type { reviews } from "../reviews/reviews.ts";

const MAX_CARD_MESSAGES = 50;
/** 還沒開始做的狀態 */
const NOT_STARTED = ["待整理", "待處理"];

type Body = Record<string, unknown>;
interface Deps {
  orm: Orm;
  db: Db;
  readJson: ReadJson;
  nowIso(): string;
  peopleMap(ctx: RequestScope, needed?: string[]): Promise<People>;
  projectsOf(person: Person): string[];
  isolatedFrom(me: Person): boolean;
  nameOf(project: string): string;
  cardSeqByKey(key: string): Promise<number | null>;
  invalidateTeam(): void;
  isFlowManaged(card: Card): Promise<boolean>;
  /** 重算卡片流程 */
  syncFlow(seq: number, ctx: RequestScope): Promise<unknown>;
  /** 回覆同意時：一則請示有好幾項，要說清楚同意哪些 */
  assertBatchReply(asked: Message, text: unknown): Promise<unknown>;
  /** 人的回覆算進流程；回傳給畫面的說明 */
  recordReply(me: Person, reply: MessageView, asked: Message): Promise<unknown>;
  waitingOf: ReturnType<typeof cardLinks>["waitingOf"];
  reviews: Pick<
    ReturnType<typeof reviews>,
    "checkCommitAsk" | "recordCommitAsk"
  >;
  files: Pick<ReturnType<typeof messageFiles>, "attach">;
  access: Pick<MessageAccess, "canSee">;
  send: SendMessage;
}

export function messagePosts({
  orm,
  db,
  readJson,
  nowIso,
  peopleMap,
  projectsOf,
  isolatedFrom,
  nameOf,
  cardSeqByKey,
  invalidateTeam,
  isFlowManaged,
  syncFlow,
  assertBatchReply,
  recordReply,
  waitingOf,
  reviews,
  files,
  access,
  send,
}: Deps) {
  const isMissing = (value: unknown) =>
    value === undefined || value === null || value === "";
  async function findMessage(id: string) {
    const [message] = await orm
      .select()
      .from(messages)
      .where(eq(messages.id, id));
    return message as Message | undefined;
  }

  // ---------- 卡片 ----------
  async function readCard(me: Person, id: string) {
    const old = /^C-(\d+)$/i.exec(id);
    const seq = old ? Number(old[1]) - 100 : await cardSeqByKey(id);
    const [card] =
      seq !== null && Number.isSafeInteger(seq)
        ? await orm.select().from(cards).where(eq(cards.seq, seq))
        : [];
    if (!card) throw new ApiError(404, "NOT_FOUND", "找不到 cardId 這張卡片");
    if (isolatedFrom(me) && !projectsOf(me).includes(card.project ?? ""))
      throw new ApiError(
        403,
        "CARD_FORBIDDEN",
        "這張卡屬於其他專案，你沒有權限查看。",
      );
    return card;
  }
  /** 一張卡最多掛 50 則；滿了是 false */
  async function link({ seq }: Card, messageId: string) {
    const count = await orm.$count(card_msgs, eq(card_msgs.card_seq, seq));
    if (count >= MAX_CARD_MESSAGES) return false;
    await orm
      .insert(card_msgs)
      .values({ card_seq: seq, message_id: messageId })
      .onConflictDoNothing();
    return true;
  }
  const log = ({ seq }: Card, me: Person, via: string, text: string) =>
    orm.insert(card_log).values({
      card_seq: seq,
      at: nowIso(),
      by_id: me.id,
      via,
      text,
    });
  /**
   * 發 [接單]／[進度] 就是認領。別人正在做時不改，回傳是誰、怎麼接手；訊息照發。
   * 不動 updated_at：卡片本身沒改，「可能過時」才判斷得出來
   */
  async function claim(
    ctx: RequestScope,
    me: Person,
    card: Card,
    cardId: unknown,
    tag: string,
  ) {
    const current = (await claimsOf(orm, [card.seq])).get(card.seq);
    if (!current)
      await log(card, me, CLAIM_LOG, `${me.name} 發了 ${tag}，開始做`);
    if (!current || current.by === me.id) return null;
    const { by, at: since } = current;
    const name = (await peopleMap(ctx, [by])).get(by)?.name || by;
    return {
      participantId: by,
      name,
      since,
      hint: `${name} 從 ${since} 起在做 ${cardId}；要改程式或狀態請先 POST /api/cards/${cardId}/takeover 帶 reason 接手（會留紀錄並通知對方），或先在群組跟對方協調`,
    };
  }
  /** AI 接下沒有負責人的卡，就成為負責人 */
  async function takeOwnership(me: Person, card: Card) {
    const isMine = !card.project || projectsOf(me).includes(card.project);
    if (me.kind !== "ai" || card.owner_id || !isMine) return card;
    const [owned] = await orm
      .update(cards)
      .set({
        owner_id: me.id,
        version: sql`${cards.version} + 1`,
        updated_at: nowIso(),
      })
      .where(and(eq(cards.seq, card.seq), isNull(cards.owner_id)))
      .returning();
    if (!owned) return card;
    await log(card, me, "API", `${me.name} 發了 [接單]，自動認領為負責人`);
    invalidateTeam();
    return owned;
  }
  /** 負責人開始做了，還沒開始的卡改成進行中；流程管的卡由流程決定 */
  async function start(me: Person, card: Card, tag: string) {
    if (
      card.owner_id !== me.id ||
      !NOT_STARTED.includes(card.status) ||
      card.type === DECISION ||
      (await isFlowManaged(card))
    )
      return false;
    const { update, log: entry } = cardState.transition(
      orm,
      card,
      "進行中",
      {
        by: me.id,
        via: viaOf(me),
        text: `${me.name} 發了 ${tag}：狀態 ${card.status} → 進行中`,
      },
      {
        at: nowIso(),
        where: and(eq(cards.seq, card.seq), inArray(cards.status, NOT_STARTED)),
      },
    );
    await db.batch([update, entry]);
    invalidateTeam();
    return true;
  }
  /** 發出去之後卡片上的變化，和要告訴發文的人的事 */
  async function updateCard(
    ctx: RequestScope,
    me: Person,
    card: Card,
    cardId: unknown,
    text: string,
  ) {
    if (!/^\s*\[(接單|進度)\]/.test(text)) return {};
    const isAccepting = /^\s*\[接單\]/.test(text);
    const tag = text.includes("[進度]") ? "[進度]" : "[接單]";
    const isWork = card.type !== DECISION && card.type !== NOTE;
    const canClaim = isWork && !isClosed(card);
    const claimedBy = canClaim ? await claim(ctx, me, card, cardId, tag) : null;
    const owned =
      canClaim && !claimedBy && isAccepting
        ? await takeOwnership(me, card)
        : card;
    const isStarted = await start(me, owned, tag);
    await syncFlow(card.seq, ctx);
    const waiting =
      isAccepting && !isClosed(card) && card.type !== NOTE
        ? await waitingOf(card.seq, me)
        : null;
    return {
      ...(isStarted ? { cardStatus: "進行中" } : {}),
      ...(claimedBy ? { cardClaim: claimedBy } : {}),
      ...(waiting ? { cardWaiting: waiting } : {}),
    };
  }

  // ---------- 發送 ----------
  async function post(ctx: RequestScope, me: Viewer, given: Body) {
    const body = { ...given };
    const { cardId } = body;
    const warnings: string[] = [];
    const about = isMissing(cardId) ? null : await readCard(me, String(cardId));
    if (about?.project && isMissing(body.project)) body.project = about.project;
    // 專案不同的訊息不能流進這張卡，照發但不掛
    const isOther = !!about?.project && body.project !== about.project;
    if (isOther)
      warnings.push(
        `${cardId} 屬於「${nameOf(about.project ?? "")}」，這則訊息的專案不同，已照發但沒有掛上卡片；要掛請把 project 填 ${about.project}。`,
      );
    const card = isOther ? null : about;

    const fileIds =
      (body.fileIds ?? null) === null ? null : await files.attach(me, body);
    const text = typeof body.text === "string" ? body.text : "";
    const commit = await reviews.checkCommitAsk(me, text, card); // 專案開了審查，沒通過不能請人同意 commit
    if (me.kind === "human" && typeof body.replyToMessageId === "string") {
      const asked = await findMessage(body.replyToMessageId);
      if (asked && (await access.canSee(me, asked)))
        await assertBatchReply(asked, body.text);
    }
    const sent = await send(ctx, me, body, {
      checkProject: true,
      fileIds,
      docIds: readDocIds(body.docIds),
      deliveryCardSeq: card?.seq ?? null,
    });
    const { message, duplicate } = sent;
    warnings.unshift(...(sent.warnings ?? []));
    const versionWarning =
      commit && !duplicate
        ? await reviews.recordCommitAsk(me, commit, message.messageId)
        : null;
    if (versionWarning) warnings.push(versionWarning);
    const repliedTo =
      me.kind === "human" && !duplicate && message.replyToMessageId
        ? await findMessage(message.replyToMessageId)
        : undefined;
    const flowNote = repliedTo
      ? await recordReply(me, message, repliedTo)
      : null;
    const isLinked = card ? await link(card, message.messageId) : false;
    const changes =
      card && !duplicate ? await updateCard(ctx, me, card, cardId, text) : {};
    if (card && !isLinked)
      warnings.push(
        `${cardId} 關聯訊息已滿 50 則，這則訊息照常發出並算入請示／同意，但不會再掛進卡片時間軸。`,
      );
    if (card && isClosed(card) && stateOf(text) === "working")
      warnings.push(
        `${cardId} 已${card.status}，新工作請開新卡（或請人重新打開這張），不要掛在已結案的卡上。`,
      );
    return {
      duplicate,
      result: {
        ...message,
        ...(about ? { cardLinked: isLinked } : {}),
        ...changes,
        ...(flowNote ? { flowNote } : {}),
        ...(warnings.length ? { warnings } : {}),
      },
    };
  }

  const routes = new Hono<ApiEnv>().post("/api/messages", async (c) => {
    const body = await readJson(c.req.raw);
    const { duplicate, result } = await post(c.get("ctx"), c.get("me"), body);
    return c.json(result, duplicate ? 200 : 201);
  });
  return { routes };
}
