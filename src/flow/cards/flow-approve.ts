// 在卡片上同意：寫下這一票、收掉通知，和把自己的一票轉給別人
import { and, eq, gt, inArray, not, notExists, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Hono } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Db,
  type Person,
} from "../../api.ts";
import type { Card } from "../../cards/card-view.ts";
import { asStatement, type Orm } from "../../db/client.ts";
import { card_step_events } from "../../db/schema.ts";
import type { Seat } from "../flow-card-types.ts";
import {
  addEvent,
  addEventIf,
  addLog,
  addLogIf,
  dismiss,
  escapeLike,
  hasEvent,
  isFor,
  isRequest,
  isWritten,
  personLog,
} from "./flow-card-writes.ts";
import type { ApproveState, ProtectState } from "../flow-condition-types.ts";
import type { LoadedFlow, Scope } from "../flow-loaded-types.ts";
import { resetsOf } from "../state/flow-progress.ts";
import type { FlowSendBack } from "./flow-send-back.ts";
import {
  conditionOf,
  notReady,
  readText,
  seatOf,
  type FlowStepOpen,
  type OpenStep,
} from "./flow-step-open.ts";
import type { CardPeople } from "../flow-loaded-types.ts";

const LABELS: Record<string, string> = {
  commit: "commit",
  pushMain: "push",
  deploy: "部署",
  migrate: "正式庫遷移",
};
export const NOT_YOUR_TURN =
  "還沒輪到這一關（前面的條件要先過、這一步要先標完成）";
export const notApprover = (message: string) =>
  new ApiError(403, "NOT_APPROVER", message);
export const humanOnly = (message: string) =>
  new ApiError(403, "HUMAN_ONLY", message);
export const isMyVote = (
  by: { participantId: string; onBehalf?: string }[],
  me: Person,
  onBehalf: unknown,
) =>
  by.some(
    (vote) =>
      vote.participantId === me.id &&
      (!onBehalf || (vote.onBehalf || me.id) === onBehalf),
  );

interface Deps extends Pick<CardPeople, "peopleMap" | "projectsOf" | "roIn"> {
  orm: Orm;
  db: Db;
  nowIso(): string;
  cardKey(card: Card): string;
  open: FlowStepOpen;
  back: Pick<FlowSendBack, "reject">;
  after(
    card: Card,
    ctx: Scope,
    me: Person,
    previous?: LoadedFlow,
  ): Promise<object>;
}
export function flowApprove({
  orm,
  db,
  nowIso,
  cardKey,
  open: {
    start,
    cardOf,
    openStep,
    notify,
    onBehalfText,
    assertWritable,
    readBody,
  },
  back: { reject },
  after,
  peopleMap,
  projectsOf,
  roIn,
}: Deps) {
  const clearAsked = async (
    { seq }: Card,
    stepId: string,
    conditionId: string,
    ids: string[],
  ) => {
    if (ids.length)
      await dismiss(
        orm,
        nowIso(),
        isRequest("flowv2", "ask", seq, stepId, conditionId),
        isFor(ids),
      );
  };
  /** 這個名額這一輪還沒有人按過。有版本的只看同一版，撤回過的不算 */
  function isVacant(
    seq: number,
    stepId: string,
    conditionId: string,
    owner: string,
    since: number,
    sha: string | null,
  ) {
    const vote = alias(card_step_events, "vote");
    const undo = alias(card_step_events, "undo");
    const isOwn = and(
      eq(vote.by_id, owner),
      sql`coalesce(${vote.value}, '') not ilike '%"onBehalf":%'`,
    );
    const isProxy = sql`${vote.value} ilike ${`%"onBehalf":"${escapeLike(owner)}"%`} escape '!'`;
    const isSameSha = sha
      ? and(
          or(
            eq(vote.value, sha),
            sql`${vote.value} ilike ${`%"sha":"${sha}"%`}`,
          ),
          notExists(
            orm
              .select({ seq: undo.seq })
              .from(undo)
              .where(
                and(
                  eq(undo.card_seq, vote.card_seq),
                  eq(undo.step_id, vote.step_id),
                  eq(undo.condition_id, vote.condition_id),
                  eq(undo.by_id, vote.by_id),
                  eq(undo.ev, "withdraw"),
                  gt(undo.seq, vote.seq),
                ),
              ),
          ),
        )
      : undefined;
    return notExists(
      orm
        .select({ seq: vote.seq })
        .from(vote)
        .where(
          and(
            eq(vote.card_seq, seq),
            eq(vote.step_id, stepId),
            eq(vote.condition_id, conditionId),
            eq(vote.ev, "approve"),
            gt(vote.seq, since),
            or(isOwn, isProxy),
            isSameSha,
          ),
        ),
    );
  }
  /** 卡片讀完之後，沒有退回、換版、跳步、暫停，這一關也沒有轉給別人 */
  const isUnchanged = (
    seq: number,
    stepId: string,
    conditionId: string,
    last: number,
  ) =>
    not(
      hasEvent(
        orm,
        seq,
        gt(card_step_events.seq, last),
        or(
          inArray(card_step_events.ev, ["back", "version", "jump", "pause"]),
          and(
            eq(card_step_events.step_id, stepId),
            eq(card_step_events.condition_id, conditionId),
            eq(card_step_events.ev, "transfer"),
          ),
        ),
      ),
    );

  /** sha：平台保護同意的版本 */
  async function approve(
    ctx: Scope,
    me: Person,
    card: Card,
    { loaded: { v2 }, step }: Pick<OpenStep, "loaded" | "step">,
    { id, delegates = [] }: ApproveState | ProtectState,
    seat: Seat,
    reason: string | null,
    sha: string | null = null,
  ) {
    const { ownerId, actorId, delegationId } = seat;
    const since = resetsOf(v2.events).seq.get(step.id) || 0;
    const last = v2.events.at(-1)?.seq || 0;
    const note = await onBehalfText(ctx, me, seat);
    const at = nowIso();
    const event = {
      stepId: step.id,
      ev: "approve",
      by: me.id,
      at,
    };
    const value =
      ownerId === actorId
        ? sha
        : {
            onBehalf: ownerId,
            ...(delegationId ? { delegationId } : {}),
            ...(sha ? { sha } : {}),
          };
    const text = sha
      ? `流程「${step.name}」同意 ${LABELS[step.action] || step.action} ${sha.slice(0, 7)}${note || "（卡片上按）"}`
      : `流程「${step.name}」點頭${note || `（${id}）`}`;
    const [saved] = await db.batch([
      asStatement(
        addEventIf(
          orm,
          card.seq,
          { ...event, conditionId: id, value, reason },
          and(
            isVacant(card.seq, step.id, id, ownerId, since, sha),
            isUnchanged(card.seq, step.id, id, last),
          ),
        ),
      ),
      asStatement(
        addLogIf(
          orm,
          personLog(card.seq, at, me, text),
          isWritten(orm, card.seq, event),
        ),
      ),
    ]);
    if (!saved)
      throw new ApiError(
        409,
        "APPROVAL_CHANGED",
        "剛剛有人處理這一票，請重新開卡確認",
      );
    // 這一票的人都不用再回；代理好幾位的，還有別票就留著
    const actorsFor = (isThisVote: boolean) =>
      delegates
        .filter((item) => (item.ownerId === ownerId) === isThisVote)
        .map((item) => item.actorId);
    const others = new Set(actorsFor(false));
    await clearAsked(
      card,
      step.id,
      id,
      [...new Set([ownerId, me.id, ...actorsFor(true)])].filter(
        (person) => !others.has(person),
      ),
    );
  }

  const STEP = "/api/cards/:id/steps/:stepId";
  const routes = new Hono<ApiEnv>()
    .post(`${STEP}/decide`, async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const body = await readBody(c);
      const card = await cardOf(c);
      const opened = await openStep(ctx, me, card, c.req.param("stepId"));
      ctx.mark("flow-check");
      const { loaded, step, current } = opened;
      const condition = conditionOf(current, body.conditionId);
      if (condition?.type === "review")
        throw invalid(
          "審查照舊用審查 API 回覆（aigile_review）；這裡只處理要人點頭",
        );
      if (condition?.type !== "approve")
        throw invalid(
          condition?.type === "judge"
            ? "檢查項目用 POST /api/cards/:id/steps/:stepId/judge"
            : "conditionId 要是這一步的要人點頭（type: approve）",
        );
      if (me.kind !== "human")
        throw humanOnly("要人點頭只有人能按，AI 不能代按");
      await assertWritable(me, card.project);
      const { result, onBehalf } = body;
      if (result !== "approve" && result !== "reject")
        throw invalid("result 只能是 approve 或 reject");
      const seat = seatOf(condition, onBehalf);
      if (!seat) {
        // 按過了再按一次，當成已經好了
        if (result === "approve" && isMyVote(condition.by, me, onBehalf))
          return c.json(await after(card, ctx, me, loaded));
        throw notApprover("你不在這一關能點頭的人裡，或這一票已按過");
      }
      if (!condition.canDecide)
        throw notReady(
          condition.state === "escalated"
            ? "退回超過上限，等升級處理"
            : NOT_YOUR_TURN,
        );
      const reason = readText(body.reason);
      if (result === "approve")
        await approve(ctx, me, card, opened, condition, seat, reason || null);
      else {
        if (!reason) throw invalid("退回一定要寫原因（reason）");
        const note = await onBehalfText(ctx, me, seat);
        await reject(ctx, me, card, loaded, step, condition, reason + note);
      }
      return c.json(await after(card, ctx, me, loaded));
    })
    // 把自己的一票轉給別人，要寫原因
    .post(`${STEP}/transfer`, async (c) => {
      const { me, ctx, card, body } = await start(c);
      if (me.kind !== "human") throw humanOnly("只有人能轉給別人同意");
      const { step, current } = await openStep(
        ctx,
        me,
        card,
        c.req.param("stepId"),
      );
      const condition = conditionOf(current, body.conditionId);
      if (!condition) throw invalid("找不到這個同意條件");
      if (condition.type !== "approve" && condition.type !== "protect")
        throw invalid("只能轉「要人同意」或平台保護的條件");
      const seat = seatOf(condition, body.onBehalf);
      if (!seat) throw notApprover("你不在這一關能點頭的人裡");
      if (!condition.open || (condition.type === "protect" && condition.held))
        throw notReady("這一關現在不能轉交");
      const toId = String(body.toId || "").trim();
      if (!toId || toId === me.id) throw invalid("請選擇另一位專案成員");
      const to = (await peopleMap(ctx)).get(toId);
      const canTake =
        to?.kind === "human" &&
        to.status === "active" &&
        projectsOf(to).includes(card.project) &&
        !roIn(to, card.project);
      if (!canTake) throw invalid("只能轉給同專案內可操作的人類成員");
      const reason = readText(body.reason);
      if (!reason) throw invalid("轉給別人同意一定要寫原因（reason）");
      const at = nowIso();
      const { ownerId } = seat;
      const note = await onBehalfText(ctx, me, seat);
      const text = `流程「${step.name}」${me.name} 把同意轉給 ${to.name}（原因：${reason}）${note}`;
      await db.batch([
        asStatement(
          addEvent(orm, card.seq, {
            stepId: step.id,
            conditionId: condition.id,
            ev: "transfer",
            value: { fromId: ownerId, toId },
            reason,
            by: me.id,
            at,
          }),
        ),
        asStatement(addLog(orm, personLog(card.seq, at, me, text))),
      ]);
      const actors = (condition.delegates ?? [])
        .filter((item) => item.ownerId === ownerId)
        .map(({ actorId }) => actorId);
      await clearAsked(
        card,
        step.id,
        condition.id,
        [...new Set([ownerId, me.id, ...actors])].filter((id) => id !== toId),
      );
      await notify(
        ctx,
        me,
        card,
        [toId],
        `[通知] ${cardKey(card)}「${step.name}」的同意已由 ${me.name} 轉給你（原因：${reason}）。`,
        `flowv2_xfer_${card.seq}_${step.id}_${condition.id}_${at}`,
      );
      return c.json(await after(card, ctx, me));
    });
  return { routes, approve };
}
export type FlowApprove = ReturnType<typeof flowApprove>;
