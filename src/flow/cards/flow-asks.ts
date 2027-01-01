// 流程叫人：請人選、同意、判檢查項目，同一輪每個人只叫一次；和走過之後把那些通知收掉
import { and, eq, gt, ilike, inArray, not, or, sql } from "drizzle-orm";
import type { Db, Person } from "../../api.ts";
import type { Card } from "../../cards/card-view.ts";
import { asStatement, type Orm, failureOf } from "../../db/client.ts";
import { card_flows, card_step_events, messages } from "../../db/schema.ts";
import type { CardStep, DecisionState, Handoff } from "../flow-card-types.ts";
import {
  addEventIf,
  addLog,
  dismiss,
  hasEvent,
  isRequest,
  requestIdOf,
  systemLog,
} from "./flow-card-writes.ts";
import type {
  ApproveState,
  JudgeState,
  ProtectState,
} from "../flow-condition-types.ts";
import type { CardPeople, LoadedNewFlow, Scope } from "../flow-loaded-types.ts";
import type { FlowStepOpen } from "./flow-step-open.ts";

const CLOSED = ["已完成", "已取消", "已封存"];
const CHOOSE_HOW = "打開這張卡，在流程那一題選答案。";

type AskedCondition = ApproveState | JudgeState | ProtectState;
interface Deps
  extends
    Pick<CardPeople, "projectsOf" | "roIn">,
    Pick<FlowStepOpen, "leadsOf" | "notify"> {
  orm: Orm;
  db: Db;
  nowIso(): string;
  cardKey(card: Card): string;
}

/** 現在輪到，該叫人了 */
export const isWaiting = (condition: AskedCondition) =>
  !!condition.open &&
  (condition.type !== "protect" || (!!condition.sha && !condition.held));
function handoffText({ why }: Handoff, waitMin: number) {
  switch (why) {
    case "none":
      return "沒有可選的 AI";
    case "gone":
      return "AI 不在專案";
    case "token":
      return "AI 的登入碼過期";
    case "declined":
      return "AI 說不確定";
    case "late":
      return `${waitMin} 分鐘沒選`;
  }
}
/** 為什麼換一隻 AI 來判 */
const JUDGE_REASONS: Record<string, string> = {
  timeout: "30 分鐘未判",
  unavailable: "已不能接單",
  noOnline: "沒有在線的 AI",
  specifiedOffline: "指定範圍暫無 AI 在線",
};

/** 鎖住這張卡的流程，同時來的請求排隊 */
export const lockFlow = (orm: Orm, seq: number) =>
  orm
    .update(card_flows)
    .set({ revision: sql`${card_flows.revision}` })
    .where(eq(card_flows.card_seq, seq));

export function flowAsks({
  orm,
  db,
  nowIso,
  cardKey,
  leadsOf,
  notify,
  projectsOf,
  roIn,
}: Deps) {
  /** 這一輪還沒叫過他，就記下來；叫過回 false */
  async function askOnce(
    { seq }: Card,
    stepId: string,
    conditionId: string,
    id: string,
    since: number,
    me: Person,
    { anyone = false }: { /** 叫過誰都算 */ anyone?: boolean } = {},
  ) {
    const value = JSON.stringify({ to: id });
    const added = await addEventIf(
      orm,
      seq,
      { stepId, conditionId, ev: "ask", value, by: me.id, at: nowIso() },
      not(
        hasEvent(
          orm,
          seq,
          eq(card_step_events.step_id, stepId),
          eq(card_step_events.condition_id, conditionId),
          eq(card_step_events.ev, "ask"),
          anyone ? undefined : eq(card_step_events.value, value),
          gt(card_step_events.seq, since),
        ),
      ),
    ).returning();
    return added.length > 0;
  }
  async function askAll(
    card: Card,
    stepId: string,
    conditionId: string,
    ids: string[],
    since: number,
    me: Person,
  ) {
    const asked: string[] = [];
    for (const id of ids)
      if (
        id !== me.id &&
        (await askOnce(card, stepId, conditionId, id, since, me))
      )
        asked.push(id);
    return asked;
  }

  /** 輪到人選，或請 AI 先建議、直接選 */
  async function askChoosers(
    ctx: Scope,
    me: Person,
    card: Card,
    { stepId, name }: CardStep,
    decision: DecisionState,
    since: number,
  ) {
    const { ai, who, rules, suggesters, suggestion } = decision;
    const head = `[通知] ${cardKey(card)}「${name}」`;
    if (ai?.turn && ai.who) {
      const id = ai.who.participantId;
      // 自己就是那隻 AI 也記：開始等的時間從這裡算
      const isNew = await askOnce(card, stepId, "aichoose", id, since, me, {
        anyone: true,
      });
      if (isNew)
        await notify(
          ctx,
          me,
          card,
          [id],
          `${head}這個決策點設定由你直接選：用 aigile_card_get 看這張卡，再用 aigile_step_decide 回（optionId、reason 必填，300 字內），哪個答案都能選。不確定就不要選：帶 result=decline 與 reason 交給人。${ai.waitMin} 分鐘沒選會改請人選。`,
          `flowv2_aichoose_ask_${card.seq}_${stepId}_${since}`,
        );
      return;
    }
    const say = async (conditionId: string, ids: string[], what: string) => {
      const asked = await askAll(card, stepId, conditionId, ids, since, me);
      await notify(
        ctx,
        me,
        card,
        asked,
        head + what,
        requestIdOf(
          "flowv2_ask",
          card.seq,
          stepId,
          conditionId,
          since,
          asked.join("_"),
        ),
      );
    };
    const whyYou = () => {
      if (rules?.unmatched) return "平台的規則都不符合，";
      return ai?.handoff
        ? `AI 沒選（${handoffText(ai.handoff, ai.waitMin)}），`
        : "";
    };
    await say(
      "choose",
      who.length
        ? who.map(({ participantId }) => participantId)
        : await leadsOf(ctx, card.project),
      `${whyYou()}輪到你選：${CHOOSE_HOW}`,
    );
    if (suggesters?.length && !suggestion)
      await say(
        "suggest",
        suggesters,
        "請你先建議選哪個：用 aigile_card_get 看這張卡，再用 aigile_step_decide 回（optionId、理由必填），人按了才算。",
      );
  }

  // ---------- 同意、檢查項目 ----------
  /** 這一條叫過的 AI 不用再判 */
  async function closeJudgeCalls(
    { seq }: Card,
    stepId: string,
    { id, judgeCalls }: Pick<JudgeState, "id" | "judgeCalls">,
    since: number,
  ) {
    const requests = (judgeCalls ?? []).map(
      ({ requestId, participantId }) =>
        requestId ||
        requestIdOf("flowv2_ask", seq, stepId, id, since, participantId),
    );
    if (requests.length)
      await dismiss(orm, nowIso(), inArray(messages.request_id, requests));
  }
  /** 叫一隻 AI 來判，換掉上一隻；沒有 AI 就請負責人。true：真的叫了 */
  async function callJudge(
    ctx: Scope,
    me: Person,
    card: Card,
    { people }: LoadedNewFlow,
    { stepId, name }: CardStep,
    condition: JudgeState,
    since: number,
  ) {
    const { id, judgeNext, judgeAssignment } = condition;
    if (!judgeNext) return false;
    const { to, reason, after: prior } = judgeNext;
    const at = nowIso();
    const requestId = requestIdOf(
      "flowv2_judge",
      card.seq,
      stepId,
      id,
      since,
      prior,
    );
    const recipients = to ? [to] : await leadsOf(ctx, card.project);
    const author = [me.id, card.owner_id, ...people.keys()]
      .map((person) => people.get(person ?? ""))
      .find(
        (person) =>
          person?.status === "active" &&
          projectsOf(person).includes(card.project) &&
          !roIn(person, card.project) &&
          !recipients.includes(person.id),
      );
    const previous = judgeAssignment?.previous?.who.name;
    const why = JUDGE_REASONS[reason];
    const target = (to && people.get(to)?.name) || "專案負責人";
    const line = `流程「${name}」檢查項目（${id}）${previous ? `${previous}${why ?? ""}，改請` : "請"}${target}${to ? "判" : "勾"}${!previous && why ? `（${why}）` : ""}`;
    const isLater = (kind: string, seq: number) =>
      and(eq(card_step_events.ev, kind), gt(card_step_events.seq, seq));
    // 先鎖這張卡的流程：請求和排程同時來也只叫一次
    const [, saved] = await db.batch([
      asStatement(lockFlow(orm, card.seq)),
      asStatement(
        addEventIf(
          orm,
          card.seq,
          {
            stepId,
            conditionId: id,
            ev: "judgeDispatch",
            value: { to, reason, requestId },
            reason: why,
            by: "system",
            at,
          },
          not(
            hasEvent(
              orm,
              card.seq,
              eq(card_step_events.step_id, stepId),
              eq(card_step_events.condition_id, id),
              or(
                isLater("judgeDispatch", Math.max(prior, since)),
                isLater("judge", since),
              ),
            ),
          ),
        ),
      ),
    ]);
    if (!saved) return false;
    await closeJudgeCalls(card, stepId, condition, since);
    await addLog(orm, systemLog(card.seq, at, line));
    if (author)
      await notify(
        ctx,
        author,
        card,
        recipients,
        `[通知] ${cardKey(card)} ${line}。\n${to ? `輪到你判檢查項目：用 aigile_step_decide 回報（conditionId=${id}，理由必填）。` : "沒有別的 AI 可以判，請打開卡片勾選並寫原因。"}`,
        requestId,
      );
    return true;
  }
  /** 該叫誰。平台保護只叫代理人：本人由請示那則訊息叫 */
  async function recipientsOf(
    ctx: Scope,
    { project }: Card,
    condition: AskedCondition,
  ) {
    const idsOf = (people: { participantId: string }[]) =>
      people.map(({ participantId }) => participantId);
    if (condition.type === "protect")
      return [
        ...new Set((condition.delegates ?? []).map(({ actorId }) => actorId)),
      ];
    if (condition.type === "approve") return idsOf(condition.pending);
    const { turn, judges } = condition;
    if (turn === "ai") return idsOf(judges.ai.slice(0, 1));
    return turn === "human" ? idsOf(judges.human) : leadsOf(ctx, project);
  }
  function askText(condition: AskedCondition) {
    if (condition.type !== "judge")
      return "輪到你點頭：打開這張卡，在流程那一步按同意或退回。";
    if (condition.turn === "ai")
      return `輪到你判檢查項目：用 aigile_card_get 看這張卡，再用 aigile_step_decide 回（conditionId=${condition.id}，理由必填）。`;
    return condition.turn === "lead"
      ? "沒有別的 AI 可以判檢查項目，請你打開這張卡勾（要寫原因）。"
      : "輪到你勾檢查項目：打開這張卡，在流程那一步勾。";
  }
  async function askApprovers(
    ctx: Scope,
    me: Person,
    card: Card,
    { people }: LoadedNewFlow,
    { stepId, name }: CardStep,
    condition: AskedCondition,
    since: number,
  ) {
    const { id, type } = condition;
    const pool = await recipientsOf(ctx, card, condition);
    const asked = await askAll(card, stepId, id, pool, since, me);
    if (!asked.length) return;
    const delegates = type === "judge" ? [] : (condition.delegates ?? []);
    // 任一位就好的一則，第一位要回覆；每位都要的一人一則
    const isTogether =
      type === "judge" ||
      (type === "approve" && condition.mode === "any" && !delegates.length);
    for (const ids of isTogether ? [asked] : asked.map((one) => [one])) {
      const seat = delegates.find(({ actorId }) => ids.includes(actorId));
      const proxy = seat
        ? `你代 ${people.get(seat.ownerId)?.name || seat.ownerId} 處理${type === "protect" ? "平台保護" : "同意"}。`
        : "";
      await notify(
        ctx,
        me,
        card,
        ids,
        `[通知] ${cardKey(card)}「${name}」${proxy}${askText(condition)}`,
        requestIdOf("flowv2_ask", card.seq, stepId, id, since, ids.join("_")),
        !seat?.delegationId,
      );
    }
  }

  /** 走過的步驟、結案的卡：「輪到你做、請你判、請你同意」都不用再回，不管是誰動的 */
  async function clearAsks({ seq, status }: Card, steps: CardStep[] = []) {
    const isClosed = CLOSED.includes(status);
    const over = steps.filter(
      (step) => isClosed || ["done", "skipped", "notRun"].includes(step.status),
    );
    if (over.length)
      await dismissSteps(
        seq,
        over.map(({ stepId }) => stepId),
        nowIso(),
      ).catch((error: Error) =>
        console.error("clear flow asks failed:", failureOf(error)),
      );
  }
  /** 這幾步發過的通知全部收掉 */
  const dismissSteps = async (seq: number, stepIds: string[], at: string) => {
    await dismiss(
      orm,
      at,
      and(
        ilike(messages.request_id, "flow%"),
        or(
          ...stepIds.flatMap((id) => [
            isRequest("flowdoer", seq, id),
            isRequest("flowv2", "*", seq, id),
          ]),
        ),
      ),
    );
  };

  return {
    askChoosers,
    callJudge,
    askApprovers,
    closeJudgeCalls,
    clearAsks,
    dismissSteps,
  };
}
export type FlowAsks = ReturnType<typeof flowAsks>;
