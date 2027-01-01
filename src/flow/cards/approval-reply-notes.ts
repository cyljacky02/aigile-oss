// 人回覆請示之後，每張卡算了沒、為什麼沒算、要去哪一步按。打字「同意照辦」時，剛好只有一關在等他就替他同意
import { eq } from "drizzle-orm";
import type { Person } from "../../api.ts";
import { mentionsCard, typedOk, type AskedItem } from "./approval-asks.ts";
import type { Card } from "../../cards/card-view.ts";
import type { Orm } from "../../db/client.ts";
import { card_log, card_step_events, messages } from "../../db/schema.ts";
import type { FlowCardLoad } from "./flow-card-load.ts";
import type { CardStep } from "../flow-card-types.ts";
import { conditionsOf } from "../state/flow-conditions.ts";
import {
  isNewFlow,
  type LoadedFlow,
  type Scope,
} from "../flow-loaded-types.ts";
import type { Message, MessageView } from "../../messages/message-view.ts";

const ARCHIVED = "已封存";

export type Reply = Pick<MessageView, "messageId" | "createdAt"> & {
  text?: unknown;
};
interface NoteItem {
  cardId: string;
  stepId: string | null;
  stepName: string;
  link: string;
  /** 沒算的原因 */
  reason?: string;
  text?: string;
}
/** counted 算了；recorded 先記下，做的人標完成、版本沒變就算；notCounted 沒算 */
interface ReplyNote {
  counted: NoteItem[];
  recorded: NoteItem[];
  notCounted: NoteItem[];
}

interface Deps {
  orm: Orm;
  nowIso(): string;
  cardKey(card: Card): string;
  load: FlowCardLoad["load"];
  stepsOf(
    card: Card,
    ctx: Scope,
    loaded: LoadedFlow,
    me: Person,
  ): Promise<CardStep[]>;
}

const isClosed = ({ status }: CardStep) =>
  status === "done" || status === "skipped";
const protectionOf = (step: CardStep) =>
  conditionsOf(step, "protect").find(({ approval }) => approval);

export function approvalReplyNotes({
  orm,
  nowIso,
  cardKey,
  load,
  stepsOf,
}: Deps) {
  /** 平台保護的動作：每一步算了沒 */
  function noteProtected(
    me: Person,
    actions: Set<string>,
    early: Set<string>,
    steps: CardStep[],
    itemOf: (step: CardStep) => NoteItem,
    note: ReplyNote,
  ) {
    for (const action of actions)
      for (const step of steps) {
        const protection = protectionOf(step);
        if (step.action !== action || !protection?.approval) continue;
        if (step.status === "notRun" || step.branch) continue;
        const skip = (reason: string, text: string) =>
          note.notCounted.push({ ...itemOf(step), reason, text });
        const { approval, eligible } = protection;
        if (early.has(action)) {
          skip("early", "還沒輪到這一步：前面做完再按才算");
          continue;
        }
        if (!eligible?.some(({ participantId }) => participantId === me.id)) {
          skip("notApprover", "你不在這一步能同意的人裡");
          continue;
        }
        const isCounted = approval.by.some(
          ({ participantId }) => participantId === me.id,
        );
        if (approval.shaMismatch || !isCounted) {
          if (!isClosed(step))
            skip("version", "版本對不上：請示的版本跟卡上這一步的不一樣");
          continue;
        }
        const isDone =
          step.phase === "done" ||
          step.phase === "pass" ||
          step.status === "done";
        (isDone ? note.counted : note.recorded).push(itemOf(step));
      }
  }
  /** 打字「同意照辦」：這張卡剛好只有一關在等他，就替他在那一關同意 */
  async function countTyped(
    me: Person,
    reply: Reply,
    card: Card,
    actions: Set<string>,
    steps: CardStep[],
    itemOf: (step: CardStep | null) => NoteItem,
    note: ReplyNote,
  ) {
    const waiting = steps
      .filter((step) => !actions.has(step.action ?? "") || !protectionOf(step))
      .flatMap((step) =>
        conditionsOf(step, "approve")
          .filter(({ canDecide }) => canDecide)
          .map((condition) => ({ step, condition })),
      );
    const [found] = waiting;
    if (waiting.length > 1) {
      note.notCounted.push({
        ...itemOf(null),
        stepName: waiting.map(({ step }) => step.name).join("、"),
        reason: "two",
        text: "這張卡同時有兩關在等你，分不出是哪一關：請到卡片上按",
      });
      return false;
    }
    if (!found) {
      if (actions.size) return false;
      const upcoming = steps.filter(
        (step) =>
          step.status === "pending" &&
          !step.branch &&
          conditionsOf(step, "approve").length > 0,
      );
      const next = upcoming.length === 1 ? upcoming[0] : null;
      note.notCounted.push({
        ...itemOf(next),
        ...(next
          ? {
              reason: "early",
              text: "還沒輪到這一步：前面做完再到卡片上按",
            }
          : {
              reason: "noMatchingStep",
              text: "目前沒有能用這則訊息同意的步驟，請查看卡片流程",
            }),
      });
      return false;
    }
    const { step, condition } = found;
    const { messageId } = reply;
    await orm.insert(card_step_events).values({
      card_seq: card.seq,
      step_id: step.stepId,
      condition_id: condition.id,
      ev: "approve",
      value: JSON.stringify({ via: "message", messageId }),
      by_id: me.id,
      at: nowIso(),
    });
    const [message] = await orm
      .select({ seq: messages.seq })
      .from(messages)
      .where(eq(messages.id, messageId));
    await orm.insert(card_log).values({
      card_seq: card.seq,
      at: nowIso(),
      by_id: me.id,
      via: "網頁",
      text: `流程「${step.name}」點頭（${condition.id}，從第 ${message?.seq ?? "?"} 則訊息按）`,
    });
    note.counted.push(itemOf(step));
    return true;
  }
  /** about：這則請示掛的卡。pending：之後要重算的，這裡算過的拿掉 */
  async function countReply(
    me: Person,
    reply: Reply,
    asked: Message,
    items: AskedItem[],
    early: Set<string>,
    about: Card[],
    pending: Map<number, LoadedFlow | null>,
    ctx: Scope,
  ): Promise<Partial<ReplyNote> | null> {
    const note: ReplyNote = { counted: [], recorded: [], notCounted: [] };
    const actions = new Set<string>(items.map(({ action }) => action));
    for (const card of about) {
      if (card.status === ARCHIVED) continue;
      if (!mentionsCard(cardKey(card), asked.text)) continue;
      const loaded = await load(card, ctx);
      if (!loaded.flow || !isNewFlow(loaded)) continue;
      const steps = await stepsOf(card, ctx, loaded, me);
      pending.delete(card.seq);
      const cardId = cardKey(card);
      const itemOf = (step: CardStep | null): NoteItem => ({
        cardId,
        stepId: step?.stepId ?? null,
        stepName: step?.name ?? "",
        link: `/#card/${encodeURIComponent(cardId)}${step ? `?step=${encodeURIComponent(step.stepId)}` : ""}`,
      });
      noteProtected(me, actions, early, steps, itemOf, note);
      if (!typedOk(reply.text)) continue;
      const isAdded = await countTyped(
        me,
        reply,
        card,
        actions,
        steps,
        itemOf,
        note,
      );
      if (isAdded) pending.set(card.seq, loaded); // 剛寫的同意還沒算進狀態
    }
    const filled = Object.entries(note).filter(([, list]) => list.length);
    return filled.length ? Object.fromEntries(filled) : null;
  }
  return { countReply };
}
