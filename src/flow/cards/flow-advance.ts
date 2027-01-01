// 卡片動過之後往下走：決策點照規則選，或叫人選、同意、判檢查項目；最後把過期的通知收掉
import { and, eq, gt, inArray, isNull, not } from "drizzle-orm";
import type { Person } from "../../api.ts";
import type { Card } from "../../cards/card-view.ts";
import type { Orm } from "../../db/client.ts";
import { card_attachments, card_step_events, docs } from "../../db/schema.ts";
import { isWaiting, type FlowAsks } from "./flow-asks.ts";
import type { FlowCardLoad } from "./flow-card-load.ts";
import type { CardStep } from "../flow-card-types.ts";
import { addEventIf, addLog, hasEvent, systemLog } from "./flow-card-writes.ts";
import { conditionsOf } from "../state/flow-conditions.ts";
import { evalDecisionRules } from "../state/flow-decision-rules.ts";
import {
  isNewFlow,
  type CardPeople,
  type LoadedFlow,
  type LoadedNewFlow,
  type NoFlow,
  type Scope,
  type WorkflowOptions,
  type WorkflowView,
} from "../flow-loaded-types.ts";
import { resetsOf } from "../state/flow-progress.ts";
import { isV2 } from "../flow-rules.ts";
import { manualStatus } from "../state/flow-status.ts";

const MAX_LOG = 500;
const IMAGES = ["png", "jpg", "jpeg", "gif", "webp"];

interface Deps extends Pick<CardPeople, "peopleMap" | "roleNamesIn"> {
  orm: Orm;
  nowIso(): string;
  asks: FlowAsks;
  load: FlowCardLoad["load"];
  cardWorkflow(
    card: Card,
    ctx: Scope,
    loaded: LoadedFlow | NoFlow | null,
    me: Person | null,
    options?: WorkflowOptions,
  ): Promise<WorkflowView | null>;
}

/** 最後一次是暫停，還沒繼續 */
export const isPaused = ({ v2 }: LoadedNewFlow) =>
  v2.events.findLast(({ ev }) => ev === "pause" || ev === "resume")?.ev ===
  "pause";
export function flowAdvance({
  orm,
  nowIso,
  asks: { askChoosers, callJudge, askApprovers, clearAsks },
  load,
  cardWorkflow,
  peopleMap,
  roleNamesIn,
}: Deps) {
  // ---------- 決策點 ----------
  /** 照規則選。true：選好了；false：剛好有人先選；null：都不符合，交給人 */
  async function chooseByRules(
    ctx: Scope,
    card: Card,
    { flow, marks, v2 }: LoadedNewFlow,
    current: CardStep,
  ) {
    const { stepId } = current;
    const step = flow.steps.find(({ id }) => id === stepId);
    const attached = await orm
      .select({ ext: docs.ext })
      .from(card_attachments)
      .innerJoin(docs, eq(docs.id, card_attachments.doc_id))
      .where(
        and(
          eq(card_attachments.card_seq, card.seq),
          eq(docs.project, card.project),
          isNull(docs.deleted_at),
          eq(card_attachments.human_only, 0),
        ),
      );
    const owner = (await peopleMap(ctx)).get(card.owner_id ?? "");
    const result = evalDecisionRules({
      flow,
      step: isV2(step) ? step : null,
      cardType: card.type,
      ownerRole: owner
        ? roleNamesIn(owner, card.project)[0] || owner.role_key || ""
        : "",
      hasAttachments: attached.length > 0,
      hasImages: attached.some(({ ext }) =>
        IMAGES.includes((ext || "").toLowerCase()),
      ),
      marks,
      events: v2.events,
    });
    if (!result || (!result.matched && result.fallback.kind !== "option"))
      return null;
    const at = nowIso();
    const last =
      v2.events.findLast(
        ({ step_id, ev }) =>
          step_id === stepId && ["choose", "back"].includes(ev),
      )?.seq || 0;
    const { optionId, label, reason } = result;
    const index = result.matched ? result.index : 0;
    const added = await addEventIf(
      orm,
      card.seq,
      {
        stepId,
        ev: "choose",
        value: {
          optionId,
          label,
          rules: true,
          ruleIndex: index,
          ruleReason: reason,
        },
        reason,
        by: "system",
        at,
      },
      not(
        hasEvent(
          orm,
          card.seq,
          eq(card_step_events.step_id, stepId),
          inArray(card_step_events.ev, ["choose", "back"]),
          gt(card_step_events.seq, last),
        ),
      ),
    ).returning();
    if (!added.length) return false;
    const text = `流程「${current.name}」平台照規則選「${label}」（${reason}${index ? `，第 ${index} 條` : ""}）`;
    await addLog(orm, systemLog(card.seq, at, text.slice(0, MAX_LOG)));
    return true;
  }
  /** 平台替卡片做了事（照規則選、叫 AI 判）就重算，回新的流程；沒有回 undefined */
  async function advance(
    card: Card,
    loaded: LoadedNewFlow,
    steps: CardStep[],
    me: Person | null | undefined,
    ctx: Scope,
    options?: WorkflowOptions,
  ): Promise<WorkflowView | undefined> {
    const { events } = loaded.v2;
    if (manualStatus(events) || !me || isPaused(loaded)) return undefined;
    const resets = resetsOf(events);
    const sinceOf = (stepId: string) => resets.seq.get(stepId) || 0;
    for (const current of steps) {
      const { decision, status, stepId } = current;
      if (!decision?.open || decision.chosen || status === "notRun") continue;
      if (decision.rules) {
        const isChosen = await chooseByRules(ctx, card, loaded, current);
        if (isChosen) return after(card, ctx, me, loaded, options);
        if (isChosen === false) continue;
      }
      await askChoosers(ctx, me, card, current, decision, sinceOf(stepId));
    }
    let isCalled = false;
    for (const current of steps)
      for (const condition of conditionsOf(
        current,
        "approve",
        "judge",
        "protect",
      )) {
        if (!isWaiting(condition)) continue;
        const since = sinceOf(current.stepId);
        if (condition.type === "judge" && condition.judgeAssignment) {
          if (await callJudge(ctx, me, card, loaded, current, condition, since))
            isCalled = true;
          continue;
        }
        await askApprovers(ctx, me, card, loaded, current, condition, since);
      }
    return isCalled ? after(card, ctx, me, loaded, options) : undefined;
  }

  /** previous：同一次請求讀過的，設定和人沿用，步驟和事件重讀 */
  async function after(
    card: Card,
    ctx: Scope,
    me: Person | null,
    previous: LoadedFlow | null = null,
    options?: WorkflowOptions,
  ): Promise<WorkflowView> {
    const loaded = await load(card, ctx, previous);
    // 專案沒設流程時沒有內容，這裡會丟錯，沿用搬之前的行為
    const view = (await cardWorkflow(card, ctx, loaded, me, options))!;
    const { steps = [] } = view;
    ctx.mark?.("flow-refresh");
    const advanced =
      loaded.flow && isNewFlow(loaded)
        ? await advance(card, loaded, steps, me, ctx, options)
        : undefined;
    await clearAsks(card, steps);
    ctx.mark?.("flow-notices");
    return advanced ?? view;
  }
  return { after, advance };
}
export type FlowAdvance = ReturnType<typeof flowAdvance>;
