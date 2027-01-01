// 人回覆請示：記下同意了哪幾項、算進卡片流程，當場告訴他算了沒、為什麼沒算
import { and, eq, ne } from "drizzle-orm";
import { ApiError, type Db, type Person } from "../../api.ts";
import {
  askItems,
  hasApprovalLine,
  isAsk,
  mentionsCard,
  repliedItems,
  typedOk,
  type AskedItem,
} from "./approval-asks.ts";
import type { Card } from "../../cards/card-view.ts";
import { approvalReplyNotes, type Reply } from "./approval-reply-notes.ts";
import { asStatement, type Orm } from "../../db/client.ts";
import { approvals, card_msgs, cards } from "../../db/schema.ts";
import { readySince } from "./flow-card-approval.ts";
import type { FlowCardLoad } from "./flow-card-load.ts";
import type { CardStep } from "../flow-card-types.ts";
import type {
  LoadedFlow,
  ReleaseBatches,
  Scope,
} from "../flow-loaded-types.ts";
import { resetsOf } from "../state/flow-progress.ts";
import { PROTECT_ACTIONS } from "../flow-rules.ts";
import type { Message } from "../../messages/message-view.ts";
import type { Repo } from "../../reviews/review-rules.ts";

// approvals.action 除了動作還有兩種提示，都不算同意
/** 還沒輪到那一步就先同意：repo 是動作，target 是那則回覆 */
export const EARLY = "early";
/** 打字「同意照辦」碰到要綁版本的動作：target 是那則回覆 */
export const TYPED_OK = "typedOk";
const ARCHIVED = "已封存";
const CARD_KEY = /\b(?:C-\d{3,}|[A-Z]{2,5}-\d+)\b/g;

interface Deps {
  orm: Orm;
  db: Db;
  nowIso(): string;
  cardKey(card: Card): string;
  releaseBatches: Pick<
    ReleaseBatches,
    "approvalState" | "batchRows" | "hasReference"
  >;
  reposMap(): Promise<Record<string, { items: Repo[] } | undefined>>;
  v2On(project: string | null): Promise<boolean>;
  load: FlowCardLoad["load"];
  /** 這張卡每一步現在的狀態；me 沒給就不算他能按什麼 */
  stepsOf(
    card: Card,
    ctx: Scope,
    loaded: LoadedFlow,
    me?: Person,
  ): Promise<CardStep[]>;
  syncFlow(
    seq: number,
    ctx: Scope,
    previous: LoadedFlow | null,
  ): Promise<unknown>;
}

export function approvalReplies({
  orm,
  db,
  nowIso,
  cardKey,
  releaseBatches: { approvalState, batchRows, hasReference },
  reposMap,
  v2On,
  load,
  stepsOf,
  syncFlow,
}: Deps) {
  const reposOf = async (project: string | null) =>
    (await reposMap())[project ?? ""]?.items ?? [];
  const isAbout = (card: Card, { text }: Message) =>
    mentionsCard(cardKey(card), text);
  const { countReply } = approvalReplyNotes({
    orm,
    nowIso,
    cardKey,
    load,
    stepsOf,
  });
  /** 請示引用的上線批次已經改過，就不算數 */
  const isVoid = async (asked: Message, items: AskedItem[]) =>
    approvalState(
      asked.text,
      asked.project ?? "",
      await batchRows([asked]),
      items,
    )?.valid === false;

  async function assertBatchReply(asked: Message, text: unknown) {
    if (!hasReference(asked.text) || !hasApprovalLine(text)) return;
    const items = askItems(asked.text, await reposOf(asked.project));
    if (await isVoid(asked, items))
      throw new ApiError(
        409,
        "BATCH_APPROVAL_VOID",
        "批次請示已作廢，請等最新版本重新請示",
      );
  }

  /** 這則請示掛的卡，加上內文寫到的卡 */
  async function cardsOf(asked: Message) {
    const linked = await orm
      .selectDistinct({ card: cards })
      .from(card_msgs)
      .innerJoin(cards, eq(cards.seq, card_msgs.card_seq))
      .where(eq(card_msgs.message_id, asked.id));
    const found = linked.map(({ card }) => card);
    const keys = new Set<string>(asked.text.match(CARD_KEY));
    if (!keys.size || !asked.project) return found;
    const inProject = await orm
      .select()
      .from(cards)
      .where(and(eq(cards.project, asked.project), ne(cards.status, ARCHIVED)));
    const seen = new Set(found.map(({ seq }) => seq));
    return [
      ...found,
      ...inProject.filter(
        (card) => !seen.has(card.seq) && keys.has(cardKey(card)),
      ),
    ];
  }

  /** 還沒輪到的動作：每張卡都還沒輪到才算。提交是前面沒做完，推、部署、遷移是提交沒做完 */
  async function earlyActions(items: AskedItem[], asked: Message) {
    const actions = new Set(
      items.map(({ action }) => action).filter((a) => PROTECT_ACTIONS.has(a)),
    );
    const early = new Map(
      [...actions].map((action) => [action, [] as boolean[]]),
    );
    if (!actions.size) return new Set<string>();
    for (const card of await cardsOf(asked)) {
      if (!isAbout(card, asked)) continue;
      const loaded = await load(card, {});
      if (!loaded.flow) continue;
      const steps = await stepsOf(card, {}, loaded);
      const resets = resetsOf(loaded.v2?.events ?? []);
      for (const step of loaded.flow.steps) {
        const current = steps.find(({ stepId }) => stepId === step.id);
        if (!current || current.status === "notRun") continue;
        early
          .get(step.action)
          ?.push(
            step.action === "commit"
              ? current.status === "pending"
              : readySince(loaded, step, resets) === null,
          );
      }
    }
    return new Set<string>(
      [...early]
        .filter(([, list]) => list.length && list.every(Boolean))
        .map(([action]) => action),
    );
  }

  async function recordReply(
    me: Person,
    reply: Reply,
    asked: Message | null | undefined,
    ctx: Scope = {},
  ) {
    if (me.kind !== "human" || !asked || !isAsk(asked.text)) return;
    if (asked.author_id === me.id) return;
    const repos = await reposOf(asked.project);
    const all = askItems(asked.text, repos);
    if (await isVoid(asked, all)) return;
    const items = repliedItems(reply.text, all, repos);
    const isTyped = typedOk(reply.text);
    const early = await earlyActions(items, asked);
    const rows = [
      ...items
        .filter(({ action }) => !early.has(action))
        .map(({ action, repo, sha }) => ({
          action: action as string,
          repo,
          target: sha,
        })),
      ...[...early].map((repo) => ({
        action: EARLY,
        repo,
        target: reply.messageId,
      })),
      // 沒算也記下是哪則回覆，畫面才能提示要按按鈕
      ...(isTyped && all.some((item) => !items.includes(item))
        ? [{ action: TYPED_OK, repo: "", target: reply.messageId }]
        : []),
    ];
    if (rows.length)
      await db.batch(
        rows.map((row) =>
          asStatement(
            orm
              .insert(approvals)
              .values({
                ...row,
                message_id: asked.id,
                reply_id: reply.messageId,
                project: asked.project || null,
                participant_id: me.id,
                at: reply.createdAt,
              })
              .onConflictDoNothing(),
          ),
        ),
      );
    if (!rows.length && !isTyped) return;
    if (!(await v2On(asked.project))) return;
    const about = await cardsOf(asked);
    // 要重算的卡；值是剛讀過的，不用再讀一次
    const pending = new Map<number, LoadedFlow | null>(
      about.map(({ seq }) => [seq, null]),
    );
    const note = await countReply(
      me,
      reply,
      asked,
      items,
      early,
      about,
      pending,
      ctx,
    );
    for (const [seq, previous] of pending) await syncFlow(seq, ctx, previous);
    return note;
  }

  return { assertBatchReply, recordReply };
}
