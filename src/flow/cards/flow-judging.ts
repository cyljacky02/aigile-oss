// 檢查項目：人和 AI 用同一支 API 判；審核單把同一個人要勾的和要按的同意一次送
import { eq, gt, not, sql } from "drizzle-orm";
import { Hono } from "hono";
import { ApiError, invalid, type ApiEnv, type Db } from "../../api.ts";
import type { Card } from "../../cards/card-view.ts";
import { asStatement, type Orm } from "../../db/client.ts";
import { card_step_events } from "../../db/schema.ts";
import {
  humanOnly,
  NOT_YOUR_TURN,
  notApprover,
  type FlowApprove,
} from "./flow-approve.ts";
import { lockFlow, type FlowAsks } from "./flow-asks.ts";
import {
  addEvent,
  addEventIf,
  addLog,
  hasEvent,
  personLog,
} from "./flow-card-writes.ts";
import type { ApproveState, JudgeState } from "../flow-condition-types.ts";
import { conditionsOf } from "../state/flow-conditions.ts";
import { judgeVote } from "../state/flow-judge.ts";
import type { Scope } from "../flow-loaded-types.ts";
import { resetsOf } from "../state/flow-progress.ts";
import type { FlowSendBack } from "./flow-send-back.ts";
import { sheetOf } from "../state/flow-sheet.ts";
import {
  notReady,
  readText,
  seatOf,
  type FlowStepOpen,
} from "./flow-step-open.ts";
import type { Person } from "../../api.ts";

const MAX_CHECKS = 20;
const STAGES = { ai: "AI 判", human: "人勾", self: "自己確認" };

interface Deps {
  orm: Orm;
  db: Db;
  nowIso(): string;
  open: Pick<FlowStepOpen, "start" | "openStep">;
  approve: FlowApprove["approve"];
  back: Pick<FlowSendBack, "reject">;
  closeJudgeCalls: FlowAsks["closeJudgeCalls"];
  after(card: Card, ctx: Scope, me: Person): Promise<object>;
}
interface Check {
  conditionId?: unknown;
  result?: unknown;
  reason?: unknown;
}
/** 檢查這一票能不能投 */
function voteOf(
  condition: JudgeState,
  me: Person,
  result: unknown,
  reason: string,
  isManager = false,
) {
  const doers = new Set(condition.doers);
  const vote = judgeVote(condition, me, result, reason, doers, isManager);
  if (vote.error) throw new ApiError(...vote.error);
  return vote;
}

export function flowJudging({
  orm,
  db,
  nowIso,
  open: { start, openStep },
  approve,
  back: { reject },
  closeJudgeCalls,
  after,
}: Deps) {
  const STEP = "/api/cards/:id/steps/:stepId";
  const routes = new Hono<ApiEnv>()
    .post(`${STEP}/judge`, async (c) => {
      const { me, ctx, card, body } = await start(c);
      const { loaded, step, current } = await openStep(
        ctx,
        me,
        card,
        c.req.param("stepId"),
      );
      const condition = conditionsOf(current, "judge").find(
        ({ id }) => id === body.conditionId,
      );
      if (!condition)
        throw invalid("conditionId 要是這一步的檢查項目（type: judge）");
      const { result } = body;
      const reason = readText(body.reason);
      const { stage, final, overrode, managerOverride } = voteOf(
        condition,
        me,
        result,
        reason,
        body.managerOverride === true,
      );
      const since = resetsOf(loaded.v2.events).seq.get(step.id) || 0;
      // AI 判的、負責人代判的，跟人勾的只算先到的那一票
      const isShared =
        stage === "ai" ||
        (stage === "human" &&
          (condition.turn === "lead" || (!!managerOverride && !condition.ai)));
      const stages = isShared ? ["ai", "human"] : [stage];
      const [, saved] = await db.batch([
        asStatement(lockFlow(orm, card.seq)),
        asStatement(
          addEventIf(
            orm,
            card.seq,
            {
              stepId: step.id,
              conditionId: condition.id,
              ev: "judge",
              value: {
                stage,
                result,
                ...(overrode ? { overrode: true } : {}),
              },
              reason: reason || null,
              by: me.id,
              at: nowIso(),
            },
            not(
              hasEvent(
                orm,
                card.seq,
                eq(card_step_events.step_id, step.id),
                eq(card_step_events.condition_id, condition.id),
                eq(card_step_events.ev, "judge"),
                gt(card_step_events.seq, since),
                sql`${card_step_events.value}::json ->> 'stage' = any(${sql.param(stages)})`,
              ),
            ),
          ),
        ),
      ]);
      if (!saved) throw notReady("這一條已經有人先判過了");
      await closeJudgeCalls(card, step.id, condition, since);
      const isPassed = result === "pass";
      const managerText = isPassed ? "負責人放行" : "負責人退回";
      const text = `流程「${step.name}」檢查項目（${condition.id}）${managerOverride ? managerText : STAGES[stage]}：${isPassed ? "符合" : "不符合"}${overrode ? "（推翻 AI）" : ""}${reason ? `：${reason}` : ""}`;
      await addLog(orm, personLog(card.seq, nowIso(), me, text));
      if (final === "fail")
        await reject(
          ctx,
          me,
          card,
          loaded,
          step,
          condition,
          reason || condition.ai?.reason || "檢查項目不符合",
        );
      return c.json(await after(card, ctx, me));
    })
    // 審核單：全部勾符合才能同意；退回只算一次
    .post(`${STEP}/sheet`, async (c) => {
      const { me, ctx, card, body } = await start(c);
      if (me.kind !== "human") throw humanOnly("審核單只有人能送，AI 不能代按");
      const { result } = body;
      if (result !== "approve" && result !== "reject")
        throw invalid("result 只能是 approve 或 reject");
      const { checks = [] } = body;
      if (!Array.isArray(checks) || checks.length > MAX_CHECKS)
        throw invalid("checks 要是最多 20 筆 { conditionId, result, reason }");
      const opened = await openStep(ctx, me, card, c.req.param("stepId"));
      const { loaded, step, current } = opened;
      const sheet = sheetOf(current.conditions, me.id);
      const judges = conditionsOf(current, "judge");
      const approval = conditionsOf(current, "approve").find(
        ({ id }) => id === sheet.approve,
      );
      if (!sheet.checks.length && !approval)
        throw notApprover("這一步現在沒有要你審的");
      if (sheet.waitOthers) throw notReady("別人的檢查或前面的關卡還沒完");
      if (!sheet.checks.length && !approval?.canDecide)
        throw notReady(NOT_YOUR_TURN);
      const given = new Map(
        (checks as (Check | null)[]).map((check) => [
          check?.conditionId,
          check ?? {},
        ]),
      );
      const isMine = (id: unknown) => sheet.checks.some((mine) => mine === id);
      if (given.size !== checks.length || ![...given.keys()].every(isMine))
        throw invalid("checks 只能放這張審核單上要你勾的項目，一項一筆");
      const isAllPassed =
        sheet.checks.every((id) => given.has(id)) &&
        [...given.values()].every((check) => check.result === "pass");
      if (result === "approve" && !isAllPassed)
        throw new ApiError(
          409,
          "CHECKS_UNFINISHED",
          "檢查項目都勾符合才能同意；有不符合就按退回",
        );
      const reason = readText(body.reason);
      if (result === "reject" && !reason)
        throw invalid("退回一定要寫原因（reason）");
      const seat =
        approval && result === "approve"
          ? seatOf(approval, body.onBehalf)
          : undefined;
      if (approval && result === "approve" && !seat)
        throw notApprover("你不在這一關能點頭的人裡");

      const at = nowIso();
      const ticked = [...given].map(([id, check]) => {
        const condition = judges.find((judge) => judge.id === id)!;
        const isPassed = check.result === "pass";
        const why =
          readText(check.reason) || (check.result === "fail" ? reason : "");
        const { stage, overrode } = voteOf(condition, me, check.result, why);
        return {
          condition,
          event: {
            stepId: step.id,
            conditionId: condition.id,
            ev: "judge",
            value: {
              stage,
              result: check.result,
              ...(overrode ? { overrode: true } : {}),
            },
            reason: why || null,
            by: me.id,
            at,
          },
          text: `流程「${step.name}」檢查項目（${condition.id}）人勾：${isPassed ? "符合" : "不符合"}${overrode ? "（推翻 AI）" : ""}${why ? `：${why}` : ""}`,
        };
      });
      if (ticked.length)
        await db.batch(
          ticked.flatMap(({ event, text }) => [
            asStatement(addEvent(orm, card.seq, event)),
            asStatement(addLog(orm, personLog(card.seq, at, me, text))),
          ]),
        );
      if (approval && seat)
        await approve(ctx, me, card, opened, approval, seat, reason || null);
      if (result === "reject") {
        const failed = ticked.find(
          ({ event }) => event.value.result === "fail",
        )?.condition;
        const first = judges.find(({ id }) => id === sheet.checks[0]);
        const target: ApproveState | JudgeState = (approval ??
          failed ??
          first)!;
        await reject(ctx, me, card, loaded, step, target, reason);
      }
      return c.json(await after(card, ctx, me));
    });
  return { routes };
}
