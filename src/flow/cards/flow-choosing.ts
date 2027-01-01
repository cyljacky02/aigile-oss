// 決策點選答案：人選、AI 建議、設定由 AI 直接選；和自動步驟失敗時由人決定
import { and, eq, gt, inArray, not, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Db,
  type Person,
  type Viewer,
} from "../../api.ts";
import type { Card } from "../../cards/card-view.ts";
import { asStatement, type Orm } from "../../db/client.ts";
import { card_step_events, messages, notifications } from "../../db/schema.ts";
import { humanOnly, notApprover } from "./flow-approve.ts";
import type { FlowAssign } from "./flow-assign.ts";
import {
  addEvent,
  addEventIf,
  addLog,
  addLogIf,
  dismiss,
  hasEvent,
  isFor,
  isWritten,
  personLog,
} from "./flow-card-writes.ts";
import type { Scope } from "../flow-loaded-types.ts";
import { ESCALATION_CHOICES } from "./flow-protect.ts";
import { descendants, isDecision } from "../flow-rules.ts";
import { isOneOf } from "../settings/flow-step-input.ts";
import {
  notReady,
  readText,
  seatOf,
  type FlowStepOpen,
} from "./flow-step-open.ts";
import type { Decision, NewStep } from "../flow-types.ts";

const MAX_AI_REASON = 300;
const YOU_MAY_WAIT = "你不用動";

interface Deps {
  orm: Orm;
  db: Db;
  nowIso(): string;
  cardKey(card: Card): string;
  open: FlowStepOpen;
  assign: Pick<FlowAssign, "plan" | "writes">;
  after(card: Card, ctx: Scope, me: Person): Promise<object>;
  /** flow-outside.ts：自動步驟再跑、放行、停掉 */
  decideAuto(
    card: Card,
    step: NewStep,
    me: Person,
    choice: (typeof ESCALATION_CHOICES)[number],
    reason: string,
  ): Promise<unknown>;
}
const notChooser = (message: string) =>
  new ApiError(403, "NOT_CHOOSER", message);
const optionsText = ({ options }: Decision) =>
  `optionId 要是這一題的答案：${options.map(({ id, label }) => `${id}（${label}）`).join("、")}`;

export function flowChoosing({
  orm,
  db,
  nowIso,
  cardKey,
  open: { start, openStep, notify, onBehalfText },
  assign,
  after,
  decideAuto,
}: Deps) {
  /** 選好了：還沒處理的「請你建議、輪到你選」收掉，AI 不會在人選完之後才被叫醒 */
  async function dropAsks({ seq }: Card, stepId: string, ids: string[]) {
    const to = [...new Set(ids)];
    if (!to.length) return;
    const startsWith = (prefix: string) =>
      sql`starts_with(${messages.request_id}, ${`${prefix}_${seq}_${stepId}_`})`;
    const asked = orm
      .select({ id: notifications.message_id })
      .from(notifications)
      .where(and(eq(notifications.status, "pending"), isFor(to)));
    await dismiss(
      orm,
      nowIso(),
      and(
        inArray(messages.id, asked),
        or(startsWith("flowv2_ask"), startsWith("flowv2_aichoose_ask")),
      ),
      isFor(to),
    );
  }

  /** 人選，或設定由這隻 AI 直接選。改選、代選、AI 選都要寫理由；改選的話後面重來 */
  async function choose(
    ctx: Scope,
    me: Viewer,
    card: Card,
    stepId: string,
    body: Record<string, unknown>,
  ) {
    const { loaded, step, current, steps } = await openStep(
      ctx,
      me,
      card,
      stepId,
    );
    const { decision } = current;
    if (!isDecision(step) || !decision) throw invalid("這一步不是決策點");
    const { ai, chosen, suggestion } = decision;
    const isAi = me.kind === "ai";
    if (isAi && !ai)
      throw humanOnly(
        `只有人能選；流程有請你建議的話用 aigile_step_decide 帶 optionId、reason，沒有就等人選，${YOU_MAY_WAIT}`,
      );
    if (isAi && !decision.canChoose) {
      if (ai?.turn)
        throw notChooser(
          `這個決策點設定由 ${ai.who?.name || "指定的 AI"} 選，你不能代選，${YOU_MAY_WAIT}`,
        );
      throw notChooser(
        chosen
          ? "已經選過了；要改選由人改"
          : `這個決策點已經改請人選，${YOU_MAY_WAIT}`,
      );
    }
    if (current.branch) throw notReady("這張卡不走這一題");
    const option = step.decision.options.find(({ id }) => id === body.optionId);
    if (!option) throw invalid(optionsText(step.decision));
    if (!decision.open) throw notReady("還沒輪到這一題（前面的步驟要先做完）");
    if (!decision.canChoose) throw notChooser("只有設定的人或專案負責人能選");
    const reason = readText(body.reason, isAi ? MAX_AI_REASON : undefined);
    const seat = seatOf(decision, body.onBehalf);
    const proxied = seat && seat.ownerId !== me.id ? seat : null;
    if (body.onBehalf && !seat) throw notChooser("你不是指定的代理人");
    if (decision.needsReason && !reason) {
      const forHuman = chosen
        ? "改選要寫原因（reason）"
        : "代選要寫原因（reason）";
      throw invalid(
        isAi
          ? "要寫理由（reason，300 字內）；不確定就不要選，帶 result=decline 與 reason 交給人"
          : forHuman,
      );
    }
    if (chosen?.optionId === option.id)
      throw new ApiError(409, "SAME_CHOICE", "已經選這個答案了");

    // 選的人可以順便指定下一步給誰
    const picks = await assign.plan(
      card,
      loaded,
      steps,
      step.id,
      me,
      body.next,
      option.id,
    );
    const at = nowIso();
    const value = {
      optionId: option.id,
      label: option.label,
      ...(proxied
        ? { onBehalf: proxied.ownerId, delegationId: proxied.delegationId }
        : {}),
      ...(decision.proxy ? { proxy: true } : {}),
      ...(isAi ? { ai: true } : {}),
      ...(suggestion ? { suggested: suggestion.label } : {}),
      ...(chosen
        ? {
            was: chosen.label,
            ...(chosen.ai
              ? {
                  aiWas: {
                    by: chosen.by.name,
                    reason: chosen.reason || "",
                  },
                }
              : {}),
            ...(chosen.rules
              ? {
                  rulesWas: {
                    reason: chosen.ruleReason || "",
                    index: chosen.ruleIndex || 0,
                  },
                }
              : {}),
          }
        : {}),
    };
    const change = chosen
      ? `改選「${option.label}」（原本${chosen.rules ? "平台照規則選" : ""}「${chosen.label}」${chosen.ai ? "，AI 選的" : ""}），後面重來`
      : `${isAi ? "由 AI 直接" : ""}選「${option.label}」`;
    const line = `流程「${step.name}」${change}${isAi ? `：${reason}` : ""}${decision.proxy ? "（專案負責人代選）" : ""}${suggestion ? `；AI 建議「${suggestion.label}」` : ""}${reason ? `：${reason}` : ""}`;
    const note = proxied ? await onBehalfText(ctx, me, proxied) : "";
    const event = { stepId: step.id, ev: "choose", by: me.id, at };
    const isChosen = isWritten(orm, card.seq, event);
    const range = [...descendants(loaded.flow, step.id)];
    // 兩個人同時按：讀到的還是最後一次才寫
    const last = loaded.v2.events.at(-1)?.seq || 0;
    const isChanged = hasEvent(
      orm,
      card.seq,
      gt(card_step_events.seq, last),
      or(
        and(
          eq(card_step_events.step_id, step.id),
          eq(card_step_events.ev, "choose"),
        ),
        inArray(card_step_events.ev, ["back", "version"]),
      ),
    );
    const [saved] = await db.batch([
      asStatement(
        addEventIf(
          orm,
          card.seq,
          { ...event, value, reason: reason || null },
          not(isChanged),
        ),
      ),
      asStatement(
        addLogIf(orm, personLog(card.seq, at, me, line + note), isChosen),
      ),
      ...(chosen && range.length
        ? [
            asStatement(
              addEventIf(
                orm,
                card.seq,
                {
                  ...event,
                  ev: "back",
                  value: {
                    to: step.id,
                    tos: [],
                    range,
                    from: step.id,
                    why: "rechoose",
                  },
                  reason,
                },
                isChosen,
              ),
            ),
          ]
        : []),
      ...assign.writes(card, loaded, me, picks, isChosen),
    ]);
    if (!saved)
      throw new ApiError(409, "CHANGED", "剛剛有人動過這張卡，請重新整理再選");
    await dropAsks(card, step.id, [
      ...(decision.suggesters ?? []),
      ...(ai?.who ? [ai.who.participantId] : []),
      ...decision.who.map(({ participantId }) => participantId),
    ]);
    const tell = (kind: string, text: string, needsReply: boolean) =>
      notify(
        ctx,
        me,
        card,
        [card.owner_id],
        text,
        `${kind}_${card.seq}_${step.id}_${Date.parse(at)}`,
        needsReply,
      );
    if (chosen)
      await tell("flowv2_choose", `[通知] ${cardKey(card)} ${line}`, true);
    else if (isAi)
      await tell(
        "flowv2_aichoose",
        `[通知] ${cardKey(card)}「${step.name}」由 ${me.name}（AI）選「${option.label}」：${reason}\n人可以在卡片上改選（要寫原因）。`,
        false,
      );
    return after(card, ctx, me);
  }

  const STEP = "/api/cards/:id/steps/:stepId";
  const routes = new Hono<ApiEnv>()
    .post(`${STEP}/choose`, async (c) => {
      const { me, ctx, card, body } = await start(c);
      return c.json(await choose(ctx, me, card, c.req.param("stepId"), body));
    })
    // AI 先建議，人按了才算；設定由 AI 直接選的，也從這裡選或說不確定
    .post(`${STEP}/suggest`, async (c) => {
      const { me, ctx, card, body } = await start(c);
      const stepId = c.req.param("stepId");
      if (me.kind !== "ai")
        throw new ApiError(403, "AI_ONLY", "建議是給 AI 的，人直接選");
      const { step, current } = await openStep(ctx, me, card, stepId);
      const { decision } = current;
      if (!isDecision(step) || !decision) throw invalid("這一步不是決策點");
      const { ai, open, chosen } = decision;
      const isDecline = !!ai && body.decline === true;
      const option = step.decision.options.find(
        ({ id }) => id === body.optionId,
      );
      if (!option && !isDecline) throw invalid(optionsText(step.decision));
      const NOT_YET =
        "還沒輪到這一題，等前面的步驟做完；現在在哪看 workflow.flowText";
      const save = async (
        ev: string,
        value: object | null,
        reason: string,
        text: string,
      ) => {
        const at = nowIso();
        const event = { stepId, ev, value, reason, by: me.id, at };
        await db.batch([
          asStatement(addEvent(orm, card.seq, event)),
          asStatement(addLog(orm, personLog(card.seq, at, me, text))),
        ]);
      };
      if (ai) {
        if (!open) throw notReady(NOT_YET);
        if (!isDecline)
          return c.json(await choose(ctx, me, card, stepId, body));
        if (!ai.turn || ai.who?.participantId !== me.id)
          throw notChooser(
            ai.turn
              ? `這個決策點設定由 ${ai.who?.name || "指定的 AI"} 選，你不能代選，${YOU_MAY_WAIT}`
              : `這個決策點已經不等 AI 選了，${YOU_MAY_WAIT}`,
          );
        const why = readText(body.reason, MAX_AI_REASON);
        if (!why)
          throw invalid("不選要寫為什麼（reason，300 字內），人看了才好選");
        await save(
          "decline",
          null,
          why,
          `流程「${step.name}」AI 沒有選，交給人選：${why}`,
        );
        return c.json(await after(card, ctx, me));
      }
      if (!open || chosen)
        throw notReady(chosen ? "已經選過了，不用再建議" : NOT_YET);
      if (!decision.canSuggest)
        throw new ApiError(
          403,
          "NOT_SUGGESTER",
          "這一題沒有請你建議；你不用動，等人選",
        );
      const reason = readText(body.reason);
      if (!reason || !option) throw invalid("建議要寫理由（reason）");
      const { id: optionId, label } = option;
      await save(
        "suggest",
        { optionId, label },
        reason,
        `流程「${step.name}」建議選「${label}」：${reason}`,
      );
      return c.json(await after(card, ctx, me));
    })
    // 自動步驟失敗：設定的人或專案負責人再跑、放行、停掉
    .post(`${STEP}/auto`, async (c) => {
      const { me, ctx, card, body } = await start(c);
      if (me.kind !== "human")
        throw humanOnly(
          "自動步驟失敗只有人能處理：再跑、放行、停掉由卡片上的人按，你不用動；知道原因就在卡上發 [進度] 說明",
        );
      const { choice } = body;
      if (!isOneOf(choice, ESCALATION_CHOICES))
        throw invalid("choice 只能是 retry、release 或 stop");
      const { step, current } = await openStep(
        ctx,
        me,
        card,
        c.req.param("stepId"),
      );
      if (!step.auto) throw invalid("這一步不是自動步驟");
      const { auto } = current;
      if (auto?.state !== "failed" || !auto.open)
        throw notReady("這一步現在沒有在等人決定");
      if (!auto.canDecide) throw notApprover("只有設定的人或專案負責人能處理");
      const reason = readText(body.reason);
      if (choice !== "retry" && !reason)
        throw invalid("放行、整張停掉要寫原因（reason）");
      await decideAuto(card, step, me, choice, reason);
      return c.json(await after(card, ctx, me));
    });
  return { routes };
}
