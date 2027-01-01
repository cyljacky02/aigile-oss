// 卡片上的先問問題、收件整理：做的人出題、整理重點、交草稿；人開新版、決定沒人回答時怎麼辦
import { and, desc, eq, not } from "drizzle-orm";
import { Hono, type Context } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Db,
  type Person,
  type Statement,
} from "../../api.ts";
import type { Card } from "../../cards/card-view.ts";
import { asStatement, type Orm } from "../../db/client.ts";
import { card_step_events } from "../../db/schema.ts";
import { humanOnly } from "../cards/flow-approve.ts";
import {
  addEvent,
  addEventIf,
  addLog,
  addLogIf,
  isWritten,
  personLog,
} from "../cards/flow-card-writes.ts";
import type { Scope, WorkflowView } from "../flow-loaded-types.ts";
import { ESCALATION_CHOICES } from "../cards/flow-protect.ts";
import type { FlowQuestionNotices } from "./flow-question-notices.ts";
import { assertMayOpen, readOpener } from "./flow-questions-input.ts";
import { OPENERS, qaId } from "./flow-questions-state.ts";
import { descendants } from "../flow-rules.ts";
import { isOneOf } from "../settings/flow-step-input.ts";
import { readText, type FlowStepOpen } from "../cards/flow-step-open.ts";

const DECISIONS = {
  retry: "再給一次",
  release: "放行",
  stop: "整張停掉",
};
/** 回答頁網址上的代號 → 事件編號 */
const seqOf = (id: string) => Number(id.slice(2));
export const assertHuman = (me: Person) => {
  if (me.kind !== "human") throw humanOnly("回答與確認只有人能做，AI 不能代答");
};

interface Deps {
  orm: Orm;
  db: Db;
  nowIso(): string;
  cardKey(card: Card): string;
  open: Pick<
    FlowStepOpen,
    "readBody" | "cardOf" | "assertWritable" | "openStep"
  >;
  notices: FlowQuestionNotices;
  cardWorkflow(
    card: Card,
    ctx: Scope,
    loaded: null,
    me: Person,
  ): Promise<WorkflowView | null>;
  after(card: Card, ctx: Scope, me: Person): Promise<object>;
}
export function flowQuestions({
  orm,
  db,
  nowIso,
  cardKey,
  open: { readBody, cardOf, assertWritable, openStep },
  notices,
  cardWorkflow,
  after,
}: Deps) {
  const { askNote, tell, doerOf, nextVersion, lockedText, hasAnswered } =
    notices;

  /** isForHuman：讀完內容就先看是不是人，再找卡片 */
  async function openAction(c: Context<ApiEnv>, isForHuman = false) {
    const me = c.get("me");
    const ctx = c.get("ctx");
    const body = await readBody(c);
    if (isForHuman) assertHuman(me);
    const card = await cardOf(c);
    await assertWritable(me, card.project);
    const opened = await openStep(ctx, me, card, c.req.param("stepId"));
    const action = opened.current.actions?.find(
      ({ id }) => id === body.actionId,
    );
    if (!action)
      throw invalid("actionId 要是這一步的做法（見 workflow.steps[].actions）");
    return { me, ctx, card, body, action, ...opened };
  }

  const QA = "/api/cards/:id/steps/:stepId/qa";
  const routes = new Hono<ApiEnv>()
    // 出題、整理重點、收件草稿
    .post(QA, async (c) => {
      const { me, ctx, card, body, step, action } = await openAction(c);
      const allowed =
        action.type === "ask"
          ? OPENERS.filter(
              (kind) =>
                kind === "ask" || (kind === "restate" && action.restate),
            )
          : (["draft"] as const);
      const { op } = body;
      if (!isOneOf(op, allowed))
        throw invalid(`op 只能是 ${allowed.join("、")}`);
      assertMayOpen(action);
      const { roundsUsed, maxRounds } = action;
      if (op === "ask" && !action.canAsk)
        throw new ApiError(
          409,
          "ROUNDS_USED",
          `最多問 ${maxRounds} 輪，已經用完；請直接整理重點`,
        );
      const round = op === "ask" ? roundsUsed + 1 : Math.max(1, roundsUsed);
      const { value, what, lead, summary } = readOpener(
        op,
        body,
        round,
        maxRounds,
      );
      const at = nowIso();
      const event = {
        stepId: step.id,
        conditionId: action.id,
        ev: op,
        by: me.id,
        at,
      };
      const text = `流程「${step.name}」${what}`;
      await db.batch([
        asStatement(addEvent(orm, card.seq, { ...event, round, value })),
        asStatement(
          addLogIf(
            orm,
            personLog(card.seq, at, me, text),
            isWritten(orm, card.seq, event),
          ),
        ),
      ]);
      const [saved] = await orm
        .select({ seq: card_step_events.seq })
        .from(card_step_events)
        .where(
          and(
            eq(card_step_events.card_seq, card.seq),
            eq(card_step_events.step_id, step.id),
            eq(card_step_events.condition_id, action.id),
            eq(card_step_events.ev, op),
            eq(card_step_events.by_id, me.id),
            eq(card_step_events.at, at),
          ),
        )
        .orderBy(desc(card_step_events.seq))
        .limit(1);
      const view = await cardWorkflow(card, ctx, null, me);
      const now = view?.steps
        ?.find(({ stepId }) => stepId === step.id)
        ?.actions?.find(({ id }) => id === action.id);
      const pool = (op === "ask" ? now?.who : now?.confirmers) ?? [];
      await tell(
        ctx,
        me,
        card,
        pool.map(({ participantId }) => participantId),
        askNote(
          card,
          lead,
          summary,
          now?.openId ?? null,
          op === "ask" ? "請開回答頁：" : undefined,
        ),
        `flowqa_${card.seq}_${saved.seq}`,
      );
      return c.json(view);
    })
    // 鎖版後要改：這一步和後面的重來，退回次數歸零
    .post(`${QA}/new-version`, async (c) => {
      const { me, ctx, card, body, loaded, step, action } = await openAction(
        c,
        true,
      );
      const { locked, canNewVersion, rounds } = action;
      const reason = readText(body.reason);
      if (!locked)
        throw new ApiError(409, "NOT_LOCKED", "還沒鎖版，不用開新版");
      if (!canNewVersion)
        throw new ApiError(
          403,
          "FORBIDDEN",
          "後面還沒動時，能確認的人、提出的人、專案負責人可以開新版；後面已經有動只有專案負責人",
        );
      if (!reason) throw invalid("開新版要寫原因（reason）");
      const at = nowIso();
      const { version } = locked;
      const text = `需求開新版（第 ${version} 版之後）：從「${step.name}」重來，後面的點頭作廢：${reason}`;
      await db.batch([
        asStatement(
          addEvent(orm, card.seq, {
            stepId: step.id,
            ev: "version",
            value: {
              requirement: version,
              range: [step.id, ...descendants(loaded.flow, step.id)],
            },
            reason,
            by: me.id,
            at,
          }),
        ),
        asStatement(addLog(orm, personLog(card.seq, at, me, text))),
      ]);
      await tell(
        ctx,
        me,
        card,
        [doerOf(loaded.people, card, rounds.at(-1)?.by.participantId)],
        `[通知] ${cardKey(card)} 需求要開新版，原因在卡上，請看 card_get 的 next 重新整理給人確認。`,
        `flowqa_newversion_${card.seq}_${step.id}_${version}`,
        true,
      );
      return c.json(await cardWorkflow(card, ctx, null, me));
    })
    // 沒人答、沒人確認、次數用完：專案負責人選再給一次、放行、停掉
    .post(`${QA}/escalation`, async (c) => {
      const { me, ctx, card, body, loaded, step, action } = await openAction(
        c,
        true,
      );
      if (action.state !== "escalated")
        throw new ApiError(409, "NOT_ESCALATED", "這一項沒有在等負責人決定");
      if (!action.canEscalate)
        throw new ApiError(403, "FORBIDDEN", "只有專案負責人能決定");
      const { choice } = body;
      if (!isOneOf(choice, ESCALATION_CHOICES))
        throw invalid("choice 只能是 retry、release 或 stop");
      const reason = readText(body.reason);
      const why = action.escalated;
      if (choice !== "retry" && !reason)
        throw invalid("放行、整張停掉要寫原因（reason）");
      const about = seqOf(action.rounds.at(-1)!.id);
      const [asked] = await orm
        .select()
        .from(card_step_events)
        .where(eq(card_step_events.seq, about));
      const at = nowIso();
      const event = {
        stepId: step.id,
        conditionId: action.id,
        by: me.id,
        at,
      };
      const log = (text: string) =>
        asStatement(addLog(orm, personLog(card.seq, at, me, text)));
      const statements: Statement[] = [
        asStatement(
          addEvent(orm, card.seq, {
            ...event,
            ev: choice,
            value: { why, to: about },
            reason: reason || null,
          }),
        ),
        log(
          `流程「${step.name}」負責人決定：${DECISIONS[choice]}${reason ? `：${reason}` : ""}`,
        ),
      ];
      // 放行：沒人回答就先照建議做，沒人確認就替他們鎖版
      if (choice === "release" && asked.ev === "ask")
        statements.push(
          asStatement(
            addEvent(orm, card.seq, {
              ...event,
              ev: "assume",
              round: about,
              value: { to: about },
              reason,
            }),
          ),
        );
      else if (choice === "release") {
        const version = await nextVersion(card.seq);
        const place = { card, step, actionId: action.id };
        const isLocked = hasAnswered(
          place,
          about,
          eq(card_step_events.ev, "lock"),
        );
        statements.push(
          asStatement(
            addEventIf(
              orm,
              card.seq,
              {
                ...event,
                ev: "lock",
                round: about,
                value: {
                  to: about,
                  by: [me.id],
                  version,
                  ...lockedText(asked),
                  release: true,
                },
                reason,
              },
              not(isLocked),
            ),
          ),
          log(
            `流程「${step.name}」需求鎖版：第 ${version} 版（負責人放行：${reason}）`,
          ),
        );
      }
      await db.batch(statements);
      const isAsk = asked.ev === "ask";
      const pool = (isAsk ? action.who : action.confirmers) ?? [];
      if (choice === "retry" && why !== "rounds")
        await tell(
          ctx,
          me,
          card,
          pool.map(({ participantId }) => participantId),
          askNote(
            card,
            `還在等你${isAsk ? "回答" : "確認"}`,
            card.reason,
            qaId(about),
          ),
          `flowqa_retry_${about}_${nowIso()}`,
        );
      else if (choice !== "stop")
        await tell(
          ctx,
          me,
          card,
          [doerOf(loaded.people, card, asked.by_id)],
          `[通知] ${cardKey(card)} 負責人決定好了，請看 card_get 的 next 接著做。`,
          `flowqa_decided_${about}_${nowIso()}`,
          true,
        );
      return c.json(await after(card, ctx, me));
    });
  return { routes };
}
