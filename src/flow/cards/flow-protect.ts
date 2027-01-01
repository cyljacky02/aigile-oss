// 平台保護在卡片上怎麼按：同意、撤回、退回、先擋著、停掉；和退回超過上限、要先符合沒過時，由人決定
import { and, eq, inArray } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Db,
  type Viewer,
} from "../../api.ts";
import type { Card } from "../../cards/card-view.ts";
import { asStatement, type Orm } from "../../db/client.ts";
import { approvals, card_msgs } from "../../db/schema.ts";
import {
  humanOnly,
  isMyVote,
  notApprover,
  type FlowApprove,
} from "./flow-approve.ts";
import {
  addEvent,
  addLog,
  personLog,
  type NewEvent,
} from "./flow-card-writes.ts";
import type { GateState, ProtectState } from "../flow-condition-types.ts";
import { conditionsOf } from "../state/flow-conditions.ts";
import type { Scope } from "../flow-loaded-types.ts";
import type { FlowSendBack } from "./flow-send-back.ts";
import {
  conditionOf,
  notReady,
  readText,
  seatOf,
  type FlowStepOpen,
  type OpenStep,
} from "./flow-step-open.ts";
import { isOneOf } from "../settings/flow-step-input.ts";

const CHOICES = [
  "approve",
  "withdraw",
  "back",
  "hold",
  "unhold",
  "stop",
] as const;
const DONE_TEXT = {
  hold: "先擋著",
  unhold: "解除擋著，回到等同意",
  stop: "整張停掉",
};
const ESCALATIONS = {
  retry: "再給一次",
  release: "放行",
  stop: "整張停掉",
};
export const ESCALATION_CHOICES = ["retry", "release", "stop"] as const;
const GATES: Record<GateState["kind"], string> = {
  review: "審查通過",
  trigger: "外面觸發過關",
  auto: "自動做完成功",
};
type Body = Record<string, unknown>;

interface Deps {
  orm: Orm;
  db: Db;
  nowIso(): string;
  cardKey(card: Card): string;
  open: Pick<FlowStepOpen, "start" | "openStep" | "notify">;
  approve: FlowApprove["approve"];
  back: Pick<FlowSendBack, "reject" | "sendBack">;
  after(card: Card, ctx: Scope, me: Viewer): Promise<object>;
}
export function flowProtect({
  orm,
  db,
  nowIso,
  cardKey,
  open: { start, openStep, notify },
  approve,
  back: { reject, sendBack },
  after,
}: Deps) {
  /** 事件和卡片紀錄 */
  const recorded = (
    { seq }: Card,
    me: Viewer,
    event: Omit<NewEvent, "by" | "at">,
    text: string,
    at = nowIso(),
  ) =>
    [
      asStatement(addEvent(orm, seq, { ...event, by: me.id, at })),
      asStatement(addLog(orm, personLog(seq, at, me, text))),
    ] as const;

  /** 綁這一步交的版本。只有能同意的人，專案負責人不能代按 */
  async function approveOnCard(
    ctx: Scope,
    me: Viewer,
    card: Card,
    opened: OpenStep,
    condition: ProtectState,
    body: Body,
  ) {
    const { approval, open, held, sha } = condition;
    const { phase } = opened.current;
    if (approval?.done && isMyVote(approval.by, me, null)) return;
    if (!open)
      throw notReady(
        phase === "done" || phase === "pass"
          ? "這一步已標完成，不用再同意"
          : "還沒輪到這一步：前面的步驟做完才能同意",
      );
    if (held) throw notReady("先擋著了，要先解除");
    const seat = seatOf(condition, body.onBehalf);
    if (!seat) throw notApprover("你不在這一步能同意的人裡，或這一票已按過");
    if (!sha)
      throw new ApiError(
        409,
        "SHA_REQUIRED",
        "還沒交版本（sha）：做的人交了才能同意",
      );
    if (body.sha && body.sha !== sha)
      throw new ApiError(
        409,
        "SHA_MISMATCH",
        "版本已變更，請重新開卡核對 SHA 後再同意",
      );
    const reason = readText(body.reason) || null;
    await approve(ctx, me, card, opened, condition, seat, reason, sha);
  }
  /** 只有提交、自己的、還沒標完成的。卡上按的和請示按的是同一筆，一起撤 */
  async function withdraw(
    ctx: Scope,
    me: Viewer,
    card: Card,
    { step }: OpenStep,
    { canWithdraw, sha = "" }: ProtectState,
    reason: string,
  ) {
    if (!canWithdraw)
      throw notReady(
        "現在沒有可以撤回的同意：只有提交、你自己同意過、而且做的人還沒標完成",
      );
    const line = `流程「${step.name}」撤回同意 commit${sha ? ` ${sha.slice(0, 7)}` : ""}`;
    const [event, log] = recorded(
      card,
      me,
      {
        stepId: step.id,
        conditionId: "sys",
        ev: "withdraw",
        value: sha || null,
        reason: reason || null,
      },
      line,
    );
    const onCard = orm
      .select({ id: card_msgs.message_id })
      .from(card_msgs)
      .where(eq(card_msgs.card_seq, card.seq));
    const replies = orm
      .delete(approvals)
      .where(
        and(
          eq(approvals.action, "commit"),
          eq(approvals.participant_id, me.id),
          sha ? eq(approvals.target, sha) : undefined,
          inArray(approvals.message_id, onCard),
        ),
      );
    await db.batch([event, asStatement(replies), log]);
    await notify(
      ctx,
      me,
      card,
      [card.owner_id],
      `[通知] ${cardKey(card)} ${line}：先不要 commit，重新有人同意才能做。`,
      `flowv2_withdraw_${card.seq}_${step.id}_${Date.now()}`,
      false,
    );
  }

  /** 要先符合的沒過，由負責人放行 */
  async function releaseGate(
    me: Viewer,
    card: Card,
    { step }: OpenStep,
    gate: GateState,
    { choice, reason: given }: Body,
  ) {
    if (choice !== "release")
      throw invalid("要先符合的條件只能放行（choice: release）");
    if (gate.state !== "missing")
      throw new ApiError(
        409,
        "NOT_MISSING",
        gate.state === "released"
          ? "已經放行過了"
          : "這個條件已經過了，不用放行",
      );
    if (!gate.canRelease)
      throw new ApiError(
        403,
        "FORBIDDEN",
        "只有專案負責人或卡片負責人（人類）能放行，而且要在這一步標完成之前",
      );
    const reason = readText(given);
    if (!reason) throw invalid("放行要寫原因（reason）");
    await db.batch([
      ...recorded(
        card,
        me,
        { stepId: step.id, conditionId: gate.id, ev: "release", reason },
        `流程「${step.name}」要先符合「${gate.stepName}」${GATES[gate.kind]}沒過，放行：${reason}`,
      ),
    ]);
  }

  const STEP = "/api/cards/:id/steps/:stepId";
  const routes = new Hono<ApiEnv>()
    .post(`${STEP}/protect`, async (c) => {
      const { me, ctx, card, body } = await start(c);
      if (me.kind !== "human")
        throw humanOnly("平台保護只有人能按，AI 不能代按");
      const { choice } = body;
      if (!isOneOf(choice, CHOICES))
        throw invalid(
          "choice 只能是 approve、withdraw、back、hold、unhold 或 stop",
        );
      const opened = await openStep(ctx, me, card, c.req.param("stepId"));
      const { loaded, step, current } = opened;
      const [condition] = conditionsOf(current, "protect");
      if (!condition?.approval) throw invalid("這一步沒有平台保護");
      const reason = readText(body.reason);
      if (choice === "approve") {
        await approveOnCard(ctx, me, card, opened, condition, body);
        return c.json(await after(card, ctx, me));
      }
      if (choice === "withdraw") {
        await withdraw(ctx, me, card, opened, condition, reason);
        return c.json(await after(card, ctx, me));
      }
      const { open, held, canDecide, canUnhold } = condition;
      const isUnhold = choice === "unhold";
      if (!(isUnhold ? canUnhold : canDecide)) {
        if (!open) throw notReady("這一步現在不是等平台保護同意");
        if (isUnhold !== !!held)
          throw notReady(held ? "先擋著了，要先解除" : "現在沒有擋著");
        throw notApprover("只有能同意這一步的人或專案負責人能按");
      }
      if (!reason) throw invalid("要寫原因（reason）");
      if (choice === "back")
        await reject(ctx, me, card, loaded, step, condition, reason);
      else {
        const at = nowIso();
        const line = `流程「${step.name}」平台保護：${DONE_TEXT[choice]}：${reason}`;
        await db.batch([
          ...recorded(
            card,
            me,
            { stepId: step.id, conditionId: "sys", ev: choice, reason },
            line,
            at,
          ),
        ]);
        await notify(
          ctx,
          me,
          card,
          [card.owner_id],
          `[通知] ${cardKey(card)} ${line}`,
          `flowv2_protect_${card.seq}_${step.id}_${Date.parse(at)}`,
          false,
        );
      }
      return c.json(await after(card, ctx, me));
    })
    // 退回超過上限：指定的人或專案負責人選再給一次、放行、停掉
    .post(`${STEP}/escalation`, async (c) => {
      const { me, ctx, card, body } = await start(c);
      const opened = await openStep(ctx, me, card, c.req.param("stepId"));
      const { loaded, step, current } = opened;
      const condition = conditionOf(current, body.conditionId);
      if (condition?.type === "gate") {
        await releaseGate(me, card, opened, condition, body);
        return c.json(await after(card, ctx, me));
      }
      if (condition?.state !== "escalated")
        throw new ApiError(409, "NOT_ESCALATED", "這個條件沒有在等升級處理");
      if (!condition.canEscalate)
        throw new ApiError(
          403,
          "FORBIDDEN",
          "只有升級指定的人或專案負責人能處理",
        );
      const { choice } = body;
      if (!isOneOf(choice, ESCALATION_CHOICES))
        throw invalid("choice 只能是 retry、release 或 stop");
      const reason = readText(body.reason);
      if (choice !== "retry" && !reason)
        throw invalid("放行、整張停掉要寫原因（reason）");
      const decided = recorded(
        card,
        me,
        {
          stepId: step.id,
          conditionId: condition.id,
          ev: choice,
          reason: reason || null,
        },
        `流程「${step.name}」升級處理：${ESCALATIONS[choice]}${reason ? `：${reason}` : ""}`,
      );
      if (choice === "retry")
        await sendBack(
          ctx,
          me,
          card,
          loaded,
          step,
          condition.back,
          reason || ESCALATIONS.retry,
          (condition.backCount || 0) + 1, // 上限加 1，次數接著算
          { before: [...decided] },
        );
      else await db.batch([...decided]);
      return c.json(await after(card, ctx, me));
    });
  return { routes };
}
