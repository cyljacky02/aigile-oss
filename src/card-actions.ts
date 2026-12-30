// 卡片上的動作：交接、接手、退回、驗證、寫紀錄、關聯訊息
import { and, asc, count, desc, eq, ilike } from "drizzle-orm";
import { Hono, type Context } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type People,
  type Person,
  type ReadJson,
  type RequestScope,
} from "./api.ts";
import type { CardTools, CreateMessage } from "./card-tools.ts";
import type { Orm } from "./db/client.ts";
import { card_log, card_msgs, cards, messages } from "./db/schema.ts";

const NOTE = "人類紀錄";
const DECISION = "決策";
const CLOSED = ["已完成", "已封存"];
/** card_log.via。最新的一筆是認領＝那個人正在做；是交接＝交出去了，等接手的人接單 */
const VIA = { claim: "認領", handover: "交接", note: "紀錄" };
/** 交接四欄 */
const FIELDS = {
  progress: "做到哪",
  changes: "改了什麼",
  nextStep: "下一步",
  caution: "注意",
};
type Field = keyof typeof FIELDS;
const FIELD_NAMES = Object.keys(FIELDS) as Field[]; // Object.keys 只推得出 string[]
const MAX_HANDOVER = 300;
const MAX_RECORD = 1000;
const MAX_MESSAGES = 50;

type Card = typeof cards.$inferSelect;
type Scope = Partial<RequestScope>;
type StoredFile = NonNullable<
  Awaited<ReturnType<CardTools["readFiles"]>>
>[number];

interface Deps {
  orm: Orm;
  readJson: ReadJson;
  /** 唯讀、密鑰、卡號：卡片的 API 都先過這關 */
  guard(c: Context<ApiEnv>): Promise<void>;
  nowIso(): string;
  /** needed：剛加入、可能還不在快取的成員 */
  peopleMap(ctx: Scope, needed?: string[]): Promise<People>;
  projectsOf(person: Person): string[];
  projectName(id: string): string;
  invalidatePeople(): void;
  /** 重算卡片流程 */
  syncFlow(seq: number, ctx: Scope): Promise<unknown>;
  canSeeMessage(
    me: Person,
    message: Pick<typeof messages.$inferSelect, "project" | "created_at">,
  ): Promise<boolean>;
  createMessage: CreateMessage;
  /** 退回的內容：JSON，或帶一個檔案的 multipart */
  readReturn(
    req: Request,
  ): Promise<Record<string, unknown> & { file?: unknown }>;
  storeReturnFile(
    me: Person,
    body: Record<string, unknown>,
    project: string | null,
  ): Promise<StoredFile>;
  tools: CardTools;
}

const isClosed = ({ status }: Card) => CLOSED.includes(status);
function assertVersion(card: Card, version: unknown) {
  if (version !== undefined && Number(version) !== card.version)
    throw new ApiError(
      409,
      "CONFLICT",
      "這張卡片剛被別人修改過，請重新讀取後再試。",
    );
}

export function cardActions({
  orm,
  readJson,
  guard,
  nowIso,
  peopleMap,
  projectsOf,
  projectName,
  invalidatePeople,
  syncFlow,
  canSeeMessage,
  createMessage,
  readReturn,
  storeReturnFile,
  tools,
}: Deps) {
  const { keyOf, view, load, save } = tools;
  async function latest({ seq }: Card) {
    const [card] = await orm.select().from(cards).where(eq(cards.seq, seq));
    return card;
  }
  async function addLog(
    { seq }: Card,
    me: Person,
    at: string,
    via: string,
    text: string,
  ) {
    const [entry] = await orm
      .insert(card_log)
      .values({ card_seq: seq, at, by_id: me.id, via, text })
      .returning({ id: card_log.id });
    return entry.id;
  }
  async function linkMessage({ seq }: Card, messageId: string) {
    await orm
      .insert(card_msgs)
      .values({ card_seq: seq, message_id: messageId })
      .onConflictDoNothing();
  }
  /** 訊息裡的卡片：【專案】卡號 標題 */
  const nameOf = (card: Card) =>
    `${card.project ? `【${projectName(card.project)}】` : ""}${keyOf(card)} ${tools.plainTitle(card.title)}`;
  /** 發訊息並掛在卡片上；失敗不影響動作本身，把原因回給呼叫的人 */
  async function tell(
    ctx: Scope,
    me: Person,
    card: Card,
    text: string,
    message: Omit<Parameters<CreateMessage>[2], "text" | "project">,
    files: StoredFile[] | null = null,
  ) {
    try {
      const sent = await createMessage(
        ctx,
        me,
        {
          ...message,
          text: files ? tools.withFiles(text, files) : text,
          project: card.project,
        },
        { fileIds: files && files.map(({ id }) => id) },
      );
      await linkMessage(card, sent.message.messageId);
      return { messageId: sent.message.messageId, failed: {} };
    } catch (error) {
      return {
        messageId: null,
        failed: {
          notifyError: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  // ---------- 交接 ----------
  /** 四欄（做到哪、改了什麼、下一步、注意），或只寫 note 的舊用法 */
  function readHandover(body: Record<string, unknown>) {
    const fields: Partial<Record<Field, string>> = {};
    for (const name of FIELD_NAMES) {
      const text = tools.readText(body, name);
      if (text) fields[name] = text;
    }
    const { progress, nextStep } = fields;
    const structured = Object.keys(fields).length > 0;
    if (structured && (!progress || !nextStep))
      throw invalid(
        "交接四欄至少要寫 progress（做到哪）與 nextStep（下一步）；changes（改了什麼）、caution（注意）選填",
      );
    const written = tools.readText({ handover: body.note }, "handover", {
      required: !structured,
    });
    if (!written && !structured)
      throw invalid(
        "交接說明（note）為必填；或改寫四欄：progress、changes、nextStep、caution",
      );
    return {
      fields,
      note:
        written ||
        `做到哪：${progress}；下一步：${nextStep}`.slice(0, MAX_HANDOVER),
      /** 只寫了四欄 */
      fieldsOnly: structured && !body.note,
    };
  }
  /**
   * 交接只換負責人、留紀錄，狀態維持；接手者接單時自己改。例外：
   * AI 交給人類＝請人類驗收，改「待確認」；其他「待確認」的交出去改「進行中」，免得接手的人掛著上一棒的等待對象；
   * 還在「待整理」的改「待處理」。流程管的卡、人類紀錄不套用
   */
  function statusAfter(
    card: Card,
    from: Person | undefined,
    to: Person,
    byFlow: boolean,
  ): { set: Partial<Card>; text: string; verifying: boolean } {
    const kept = {
      set: {},
      text: `狀態維持：${card.status}`,
      verifying: false,
    };
    if (byFlow) return kept;
    if (card.type !== NOTE && from?.kind === "ai" && to.kind === "human")
      return {
        set: { status: "待確認", wait_for_id: to.id },
        text: `狀態 ${card.status} → 待確認，等 ${to.name} 驗收`,
        verifying: true,
      };
    if (card.status === "待確認")
      return {
        set: { status: "進行中", wait_for_id: null },
        text: "狀態 待確認 → 進行中",
        verifying: false,
      };
    if (card.status === "待整理" && card.type !== NOTE)
      return {
        set: { status: "待處理" },
        text: `狀態 待整理 → 待處理，等 ${to.name} 接手`,
        verifying: false,
      };
    return kept;
  }
  async function readReceiver(
    me: Person,
    card: Card,
    people: People,
    value: unknown,
  ) {
    const id = await tools.readPerson(people, value, "接手者");
    const to = people.get(id ?? "");
    if (!to) throw invalid("toId 為必填：要交給誰");
    if (to.id === card.owner_id || to.id === me.id)
      throw new ApiError(400, "SAME_OWNER", "不能交給目前的負責人或自己。");
    if (!projectsOf(to).includes(card.project ?? ""))
      throw new ApiError(
        400,
        "PROJECT_MISMATCH",
        `接手者不屬於這張卡的專案（${card.project}）；只能交給同專案成員，或兩邊都屬於的成員。`,
      );
    if (card.type === NOTE) tools.humansOnly(people, [to.id]);
    return to;
  }

  const routes = new Hono<ApiEnv>()
    // 負責人把卡交給指定成員；平台代交接者在群組發一則 [交接] 並 @ 對方
    .post("/api/cards/:id/handover", async (c) => {
      await guard(c);
      const me = c.get("me");
      const ctx = c.get("ctx");
      const body = await readJson(c.req.raw);
      const card = await load(c.req.param("id"), me);
      if (card.type === NOTE && me.kind !== "human") throw tools.noteReadOnly();
      if (me.kind === "ai" && card.owner_id !== me.id)
        throw new ApiError(
          403,
          "NOT_CARD_OWNER",
          "AI 只能交接自己負責的卡片。",
        );
      if (card.type === DECISION)
        throw new ApiError(
          400,
          "NO_HANDOVER_DECISION",
          "決策卡片不能交接，它本來就在等決策者決定。",
        );
      if (isClosed(card))
        throw new ApiError(
          400,
          "CARD_CLOSED",
          "已完成或已封存的卡片不能交接。",
        );
      assertVersion(card, body.version);
      const people = await peopleMap(ctx, [String(body.toId ?? "")]);
      const to = await readReceiver(me, card, people, body.toId);
      const { fields, note, fieldsOnly } = readHandover(body);
      if (card.type === NOTE && body.fileIds != null)
        throw invalid("人類紀錄交接不發群組訊息，不能附檔");
      const files = await tools.readFiles(me, body);
      const from = people.get(card.owner_id || me.id);
      const byFlow = await tools.isFlowManaged(card);
      const { set, text, verifying } = statusAfter(card, from, to, byFlow);
      const at = nowIso();
      await save(
        card,
        {
          owner_id: to.id,
          ...(card.wait_for_id === to.id ? { wait_for_id: null } : {}),
          ...set,
        },
        [`交接 ${from?.name || me.name} → ${to.name}：${note}（${text}）`],
        me,
        at,
      );
      if (byFlow) await syncFlow(card.seq, ctx);
      // 交接後認領清空，等接手的人 [接單]
      await addLog(
        card,
        me,
        at,
        VIA.handover,
        JSON.stringify({
          to: to.id,
          ...fields,
          ...(fieldsOnly ? {} : { note }),
        }),
      );
      invalidatePeople();
      if (card.type === NOTE)
        return c.json({
          ...view(await latest(card), people),
          handoverMessageId: null, // 人類紀錄不發群組訊息
        });
      const lines = FIELD_NAMES.flatMap((name) =>
        fields[name] && !(name === "progress" && fieldsOnly)
          ? [`\n• ${FIELDS[name]}：${fields[name]}`]
          : [],
      );
      const { messageId, failed } = await tell(
        ctx,
        me,
        card,
        `[交接] ${nameOf(card)} → @${to.name}：${fieldsOnly ? fields.progress : note}（${verifying ? "等你驗收" : text}）${lines.join("")}`,
        {
          requestId: `handover_${card.uid}_${card.version}`,
          recipientIds: [to.id],
        },
        files,
      );
      return c.json({
        ...view(await latest(card), people),
        handoverMessageId: messageId,
        ...failed,
      });
    })
    // 別人正在做的卡，要改程式或狀態前先接手。不是鎖定：留紀錄、通知原本在做的人，認領改成自己。
    // 沒人認領時就是單純認領。不改負責人、不改狀態
    .post("/api/cards/:id/takeover", async (c) => {
      await guard(c);
      const me = c.get("me");
      const ctx = c.get("ctx");
      const body = await readJson(c.req.raw);
      const card = await load(c.req.param("id"), me);
      if (card.type === NOTE && me.kind !== "human") throw tools.noteReadOnly();
      if (card.type === DECISION)
        throw new ApiError(
          400,
          "NO_CLAIM_DECISION",
          "決策卡片不用認領，它在等決策者決定。",
        );
      if (isClosed(card))
        throw new ApiError(
          400,
          "CARD_CLOSED",
          "已完成或已封存的卡片不能接手；新工作請開新卡。",
        );
      const people = await peopleMap(ctx);
      const claim = await tools.claimOf(card.seq);
      if (claim?.by === me.id)
        return c.json({
          ...view(card, people),
          claim: tools.markOf(people, claim.by, claim.at),
          alreadyClaimed: true,
        });
      const reason = tools.readText({ takeover: body.reason }, "takeover", {
        required: !!claim,
      });
      const previous = people.get(claim?.by ?? "");
      if (claim && !reason)
        throw invalid(
          `這張卡 ${previous?.name || claim.by} 正在做，接手要寫 reason（為什麼由你接手）`,
        );
      const at = nowIso();
      await addLog(
        card,
        me,
        at,
        VIA.claim,
        claim
          ? `${me.name} 接手（原本 ${previous?.name || claim.by} 從 ${claim.at} 起在做）：${reason}`
          : `${me.name} 認領，開始做${reason ? `：${reason}` : ""}`,
      );
      // 不加 version：認領不是卡片欄位，不要讓負責人的 PATCH 撞版本
      await orm
        .update(cards)
        .set({ updated_at: at })
        .where(eq(cards.seq, card.seq));
      const shown = {
        ...view({ ...card, updated_at: at }, people),
        claim: tools.markOf(people, me.id, at),
      };
      if (!claim || !previous) return c.json(shown);
      // 通知原本在做的人，只是知會；人類紀錄不發群組訊息
      const { messageId, failed } =
        card.type === NOTE
          ? { messageId: null, failed: {} }
          : await tell(
              ctx,
              me,
              card,
              `[通知] ${nameOf(card)}：${me.name} 接手，@${previous.name} 請先停手、把做到哪交代一下。原因：${reason}`,
              {
                requestId: `takeover_${card.uid}_${at}`.slice(0, 128),
                recipientIds: [previous.id],
                replyFrom: [],
              },
            );
      return c.json({
        ...shown,
        previousClaim: tools.markOf(people, claim.by, claim.at),
        takeoverMessageId: messageId,
        ...failed,
      });
    })
    // 人類驗收不通過：卡回到交過來的那個 AI、狀態回進行中；原因發一則回覆到交接訊息
    .post("/api/cards/:id/reject", async (c) => {
      await guard(c);
      const me = c.get("me");
      const ctx = c.get("ctx");
      if (me.kind !== "human")
        throw new ApiError(403, "FORBIDDEN", "只有人類能退回驗收。");
      const body = await readReturn(c.req.raw);
      const card = await load(c.req.param("id"), me);
      if (
        card.type === NOTE ||
        card.type === DECISION ||
        card.status !== "待確認"
      )
        throw new ApiError(
          400,
          "NOT_VERIFYING",
          "只有「等驗收」（待確認、不是決策卡）的卡片可以退回。",
        );
      if (card.owner_id !== me.id && card.wait_for_id !== me.id)
        throw new ApiError(403, "NOT_CARD_OWNER", "只有負責驗收的人能退回。");
      assertVersion(card, body.version);
      const reason = tools.readText({ reason: body.reason }, "reason", {
        required: true,
      });
      if (!reason) throw invalid("退回原因（reason）為必填");
      const people = await peopleMap(ctx);
      // 交過來的 AI：這張卡最近一則由 AI 發的 [交接] 訊息的作者
      const handovers = await orm
        .select({ id: messages.id, author: messages.author_id })
        .from(card_msgs)
        .innerJoin(messages, eq(messages.id, card_msgs.message_id))
        .where(
          and(
            eq(card_msgs.card_seq, card.seq),
            ilike(messages.text, "[交接]%"),
          ),
        )
        .orderBy(desc(messages.seq))
        .limit(20);
      const [source] = handovers.flatMap(({ id, author }) => {
        const ai = people.get(author);
        return ai?.kind === "ai" && ai.status === "active" ? [{ id, ai }] : [];
      });
      if (!source)
        throw new ApiError(
          400,
          "NO_HANDOVER_SOURCE",
          "找不到把這張卡交過來的 AI，請改用「交接」交給要處理的人。",
        );
      if (body.file && body.fileIds != null)
        throw invalid("附件請擇一：multipart 的 file，或 JSON 的 fileIds");
      const files =
        (await tools.readFiles(me, body)) ||
        (body.file ? [await storeReturnFile(me, body, card.project)] : null);
      const { ai } = source;
      await save(
        card,
        { owner_id: ai.id, status: "進行中", wait_for_id: null },
        [`退回 ${me.name} → ${ai.name}：${reason}（狀態 待確認 → 進行中）`],
        me,
        nowIso(),
      );
      invalidatePeople();
      const { messageId, failed } = await tell(
        ctx,
        me,
        card,
        `[退回] ${nameOf(card)} → @${ai.name}：${reason}`,
        {
          requestId: `reject_${card.uid}_${card.version}`,
          replyToMessageId: source.id,
          recipientIds: [ai.id],
        },
        files,
      );
      return c.json({
        ...view(await latest(card), people),
        rejectMessageId: messageId,
        ...failed,
      });
    })
    .post("/api/cards/:id/verify", async (c) => {
      await guard(c);
      const me = c.get("me");
      const card = await load(c.req.param("id"), me);
      if (card.type === NOTE && me.kind !== "human") throw tools.noteReadOnly();
      if (card.status !== "已完成")
        throw new ApiError(
          409,
          "NOT_DONE",
          "卡片要先是「已完成」才能標為已驗證。",
        );
      if (card.verified_by)
        throw new ApiError(409, "ALREADY_VERIFIED", "這張卡片已經驗證過了。");
      if (card.done_by === me.id)
        throw new ApiError(
          403,
          "SELF_VERIFY",
          "完成者不能自己標為已驗證，請由其他人或其他 AI 驗證。",
        );
      const at = nowIso();
      await save(
        card,
        { verified_by: me.id, verified_at: at },
        ["標為已驗證"],
        me,
        at,
      );
      return c.json(view(await latest(card), await peopleMap(c.get("ctx"))));
    })
    // 只存卡上、不通知的紀錄，只給人寫
    .post("/api/cards/:id/notes", async (c) => {
      await guard(c);
      const me = c.get("me");
      const card = await load(c.req.param("id"), me);
      if (me.kind !== "human")
        throw card.type === NOTE
          ? tools.noteReadOnly()
          : new ApiError(
              403,
              "HUMAN_ONLY",
              "紀錄只給人寫；AI 請用想法與回覆（會發到群組）。",
            );
      if (card.type === DECISION)
        throw invalid("決策卡沒有紀錄；請用想法與回覆（會發到群組）。");
      const text = String((await readJson(c.req.raw)).text ?? "").trim();
      if (!text) throw invalid("紀錄不能空白");
      if (text.length > MAX_RECORD) throw invalid(`紀錄上限 ${MAX_RECORD} 字`);
      const at = nowIso();
      const noteId = await addLog(card, me, at, VIA.note, text);
      await orm
        .update(cards)
        .set({ updated_at: at, version: card.version + 1 })
        .where(eq(cards.seq, card.seq));
      const people = await peopleMap(c.get("ctx"));
      return c.json({
        cardId: keyOf(card),
        noteId,
        notes: (await notesOf(card.seq)).map((note) => noteView(people, note)),
      });
    })
    .post("/api/cards/:id/messages", async (c) => {
      await guard(c);
      const me = c.get("me");
      const card = await load(c.req.param("id"), me);
      if (card.type === NOTE && me.kind !== "human") throw tools.noteReadOnly();
      tools.requireEdit(me, card);
      const messageId = String((await readJson(c.req.raw)).messageId || "");
      const [message] = await orm
        .select()
        .from(messages)
        .where(eq(messages.id, messageId));
      if (!message || !(await canSeeMessage(me, message)))
        throw invalid("找不到這則訊息"); // 看不到的訊息不能掛
      if (message.project && card.project && message.project !== card.project)
        throw invalid("這則訊息屬於另一個專案，不能掛到這張卡");
      const [{ n }] = await orm
        .select({ n: count() })
        .from(card_msgs)
        .where(eq(card_msgs.card_seq, card.seq));
      if (n >= MAX_MESSAGES)
        throw invalid(`一張卡片最多關聯 ${MAX_MESSAGES} 則訊息`);
      await linkMessage(card, messageId);
      return c.json({ cardId: keyOf(card), messageId });
    });

  /** 卡上的紀錄，舊的在前 */
  const notesOf = (seq: number) =>
    orm
      .select()
      .from(card_log)
      .where(and(eq(card_log.card_seq, seq), eq(card_log.via, VIA.note)))
      .orderBy(asc(card_log.id));
  const noteView = (
    people: People,
    { id, at, by_id, text }: typeof card_log.$inferSelect,
  ) => ({ noteId: id, at, by: tools.personRef(people, by_id), text });

  return { routes, notesOf, noteView };
}
