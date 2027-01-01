// 退回上一階段：上一張卡退到指定的步驟重做，兩邊都記；退太多次交給專案負責人
import { and, eq } from "drizzle-orm";
import { ApiError, invalid, type Db, type Person } from "../../api.ts";
import { viaOf } from "../../cards/card-store.ts";
import type { Card } from "../../cards/card-view.ts";
import { asStatement, type Orm } from "../../db/client.ts";
import { card_step_events } from "../../db/schema.ts";
import type { FlowCardLoad } from "./flow-card-load.ts";
import { addEvent, addLog, type NewEvent } from "./flow-card-writes.ts";
import type { CardPeople, Scope } from "../flow-loaded-types.ts";
import { descendants, hasV2 } from "../flow-rules.ts";
import {
  canRedo,
  maxBackOf,
  noStage,
  STAGE,
  type FlowStage,
} from "./flow-stage.ts";
import type { SendMessage } from "../../messages/message-send.ts";
import { keepSoFar } from "../../request-transaction.ts";

interface Deps extends Pick<CardPeople, "peopleMap"> {
  orm: Orm;
  db: Db;
  nowIso(): string;
  cardKey(card: Card): string;
  createMessage: SendMessage;
  leadersOf: FlowCardLoad["leadersOf"];
  /** 重算那張卡、叫醒輪到的人 */
  after(card: Card, ctx: Scope, me: Person): Promise<unknown>;
  stage: Pick<FlowStage, "cardOf" | "flowOf">;
}
export function flowStageBack({
  orm,
  db,
  nowIso,
  cardKey,
  createMessage,
  leadersOf,
  after,
  peopleMap,
  stage: { cardOf, flowOf },
}: Deps) {
  const log = (seq: number, me: Person, at: string, text: string) =>
    addLog(orm, { card_seq: seq, at, by_id: me.id, via: "系統", text });
  /** 通知沒送到不影響已經存好的 */
  async function say(
    ctx: Scope,
    me: Person,
    { project }: Card,
    ids: (string | null)[],
    text: string,
    requestId: string,
    needsReply = true,
  ) {
    const to = [...new Set(ids)].filter(
      (id): id is string => !!id && id !== me.id,
    );
    if (to.length)
      await createMessage(ctx, me, {
        project,
        text,
        recipientIds: to,
        replyFrom: needsReply ? [to[0]] : [],
        requestId,
      }).catch(() => null);
  }
  async function sendBack(
    ctx: Scope,
    me: Person,
    card: Card,
    source: Card,
    reason: string,
    stepId?: unknown,
  ) {
    const flow = await flowOf(source.seq);
    if (!flow || !hasV2(flow))
      throw noStage("上一階段的卡沒有新版流程，不能退回");
    const max = maxBackOf(flow);
    const used = await orm.$count(
      card_step_events,
      and(
        eq(card_step_events.card_seq, card.seq),
        eq(card_step_events.step_id, STAGE),
        eq(card_step_events.ev, "stageBack"),
      ),
    );
    const at = nowIso();
    const key = cardKey(card);
    const sourceKey = cardKey(source);
    if (used >= max) {
      await log(
        card.seq,
        me,
        at,
        `想退回上一階段 ${sourceKey}，但已經退 ${used} 次（上限 ${max}），交給專案負責人：${reason}`,
      );
      const { leads } = await leadersOf(ctx, await peopleMap(ctx), card);
      await say(
        ctx,
        me,
        card,
        leads,
        `[需確認] ${key} 想退回上一階段 ${sourceKey}，但已經退 ${used} 次（上限 ${max}）。理由：${reason}\n選項：\n- 照退：到上一階段的卡換流程版本或調高上限\n- 不退：照現在的內容做下去`,
        `stage_limit_${card.seq}_${used}`,
      );
      keepSoFar();
      throw new ApiError(
        409,
        "BACK_LIMIT",
        `已經退回上一階段 ${used} 次（上限 ${max}），已通知專案負責人處理`,
      );
    }
    // 沒指定就退到上一階段最後一個人做的步驟
    const step = stepId
      ? flow.steps.find(({ id }) => id === stepId)
      : flow.steps.findLast(canRedo);
    if (!step || !canRedo(step))
      throw invalid(
        "stepId 要是上一階段流程裡人做的步驟（不能是決策點、自動步驟、提交／推／遷移／部署）",
      );
    const count = used + 1;
    const range = [step.id, ...descendants(flow, step.id)];
    const back: NewEvent = {
      stepId: step.id,
      ev: "back",
      value: {
        to: step.id,
        tos: [step.id],
        range,
        from: step.id,
        why: "stage",
        card: card.seq,
      },
      reason,
      by: me.id,
      at,
    };
    const counted: NewEvent = {
      stepId: STAGE,
      ev: "stageBack",
      round: count,
      value: { to: source.seq, step: step.id },
      reason,
      by: me.id,
      at,
    };
    const logRow = (seq: number, text: string) => ({
      card_seq: seq,
      at,
      by_id: me.id,
      via: viaOf(me),
      text,
    });
    await db.batch([
      asStatement(addEvent(orm, source.seq, back)),
      asStatement(addEvent(orm, card.seq, counted)),
      asStatement(
        addLog(
          orm,
          logRow(
            source.seq,
            `下一階段 ${key} 退回到「${step.name}」（第 ${count} 次）：${reason}`,
          ),
        ),
      ),
      asStatement(
        addLog(
          orm,
          logRow(
            card.seq,
            `退回上一階段 ${sourceKey} 的「${step.name}」（第 ${count}／${max} 次）：${reason}`,
          ),
        ),
      ),
    ]);
    await after(source, ctx, me).catch(() => null);
    const now = await cardOf(source.seq); // 負責人可能跟著流程轉了
    if (now)
      await say(
        ctx,
        me,
        now,
        [now.owner_id],
        `[交接] ${sourceKey}「${source.title}」被下一階段 ${key} 退回到「${step.name}」（第 ${count}／${max} 次），請改好再走完流程。原因：${reason}`,
        `stage_back_${card.seq}_${count}`,
      );
    return {
      cardId: key,
      back: {
        to: sourceKey,
        stepId: step.id,
        stepName: step.name,
        used: count,
        max,
      },
    };
  }

  return { log, say, sendBack };
}
export type FlowStageBack = ReturnType<typeof flowStageBack>;
