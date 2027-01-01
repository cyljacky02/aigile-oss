// 卡片上正在走的一步，現在在等誰、做什麼。只給欄位，那一句話由畫面照 kind 組；人寫的字（檢查項目、原因）只當資料
import type { CardStep, DecisionState, TodoState } from "../flow-card-types.ts";
import type { JudgeState, ProtectState } from "../flow-condition-types.ts";
import {
  conditionsOf,
  isPassed,
  missingItems,
  type ConditionOf,
} from "./flow-conditions.ts";
import {
  cut,
  doing,
  idOf,
  idsOf,
  lastBackOf,
  reviewing,
  type StatusContext,
  type StepLine,
} from "./flow-status-work.ts";

// ---------- 要處理才能往下 ----------
/** 能選的人都不在，就找專案負責人 */
function choosing(
  { events, leads }: StatusContext,
  step: CardStep,
  { ai, who, suggestion }: DecisionState,
): StepLine {
  const item = cut(step.name);
  // 等 AI 直接選，不進人的「要你處理」
  if (ai?.turn && ai.who)
    return { kind: "choose", waits: [ai.who.participantId], item };
  const people = idsOf(who);
  const reason = lastBackOf(events, step, ["back"])?.reason;
  return {
    kind: "choose",
    waits: people.length ? people : idsOf(leads),
    item,
    ...(suggestion
      ? { ai: { result: cut(suggestion.label), by: idOf(suggestion.by) } }
      : {}),
    ...(reason ? { reason: cut(reason) } : {}),
  };
}
/** 退回、問問題超過次數 */
function overLimit(
  { escalators, leads }: StatusContext,
  step: CardStep,
): StepLine | null {
  const condition = conditionsOf(step, "judge", "review", "approve").find(
    ({ state }) => state === "escalated",
  );
  if (condition) {
    const max = condition.back.max ?? step.back?.max ?? null;
    return {
      kind: "overLimit",
      waits: idsOf([...escalators(condition.back), ...leads]),
      round: max,
      max,
      reason: cut(condition.rejects.at(-1)?.reason),
    };
  }
  const todo = step.actions?.find(({ state }) => state === "escalated");
  if (!todo) return null;
  const { roundsUsed: round, maxRounds: max } = todo;
  return {
    kind: "overLimit",
    act: "ask",
    waits: idsOf(leads),
    ...(max ? { round, max } : {}),
  };
}
/** 開始前要有的還沒交齊 */
function lacking(step: CardStep): StepLine | null {
  if (step.phase !== "before") return null;
  const missing = conditionsOf(step, "require").filter(
    ({ state }) => state === "missing",
  );
  if (!missing.length) return null;
  const items = missing
    .flatMap(missingItems)
    .map(({ key, label }) => ({ key, ...(label ? { label } : {}) }));
  return { kind: "missing", items };
}
function automatic(
  { leads }: StatusContext,
  { type, state, deciders, result, launcher }: NonNullable<CardStep["auto"]>,
): StepLine {
  if (state === "failed")
    return {
      kind: "autoFailed",
      act: type,
      waits: idsOf(deciders?.length ? deciders : leads),
      reason: cut(result),
    };
  if (launcher && !launcher.online)
    return {
      kind: "autoOffline",
      act: "script",
      launcher: cut(launcher.name),
    };
  return { kind: "autoRunning", act: type };
}
/** 問了問題，等人回答或確認 */
function answering({ state, who, confirmers, rounds }: TodoState): StepLine {
  const { answers = [], confirms = [] } = rounds.at(-1) ?? {};
  const replied = idsOf([...answers, ...confirms].map(({ by }) => by));
  const isAsking = state === "waiting";
  const waits = idsOf(!isAsking && confirmers.length ? confirmers : who);
  return {
    kind: "approve",
    act: isAsking ? "answer" : "confirm",
    waits: waits.filter((id) => !replied.includes(id)),
  };
}
/** 等人同意平台保護，同時留著做的人 */
function protecting(
  { doers, ownerId }: StatusContext,
  step: CardStep,
  { approval }: ProtectState,
  act: string,
): StepLine {
  const { ids } = doers(step);
  const working = ids.length ? ids : ownerId ? [ownerId] : [];
  return {
    kind: "approve",
    act,
    waits: idsOf(approval?.missing),
    ...(working.length ? { doers: working } : {}),
  };
}

// ---------- 做完了，等條件過 ----------
/** 檢查項目是一起開的，先說輪到人的那一條 */
function judging(
  context: StatusContext,
  step: CardStep,
  first: JudgeState,
): StepLine {
  const open = conditionsOf(step, "judge").filter((item) => !isPassed(item));
  const human = open.find(({ turn }) => turn === "human" || turn === "lead");
  if (human) {
    const { turn, judges, text, ai } = human;
    const isLead = turn === "lead";
    return {
      kind: "tick",
      waits: idsOf(isLead ? context.leads : judges.human),
      item: cut(text),
      ...(isLead ? { act: "noJudge" } : {}),
      ...(ai ? { ai: { result: ai.result, by: idOf(ai.by) } } : {}),
    };
  }
  const waiting = open.find(({ turn }) => turn === "ai");
  if (waiting)
    return {
      kind: "aiJudging",
      waits: idsOf(waiting.judges.ai).slice(0, 1),
      item: cut(waiting.text),
    };
  return { ...doing(context, step, "selfCheck"), item: cut(first.text) };
}
function agreeing({ by, pending, eligible }: ConditionOf<"approve">): StepLine {
  const agreed = idsOf(by);
  return {
    kind: "approve",
    act: "agree",
    waits: pending
      ? idsOf(pending)
      : idsOf(eligible).filter((id) => !agreed.includes(id)),
  };
}
/** 照順序第一個沒過的 */
function passing(context: StatusContext, step: CardStep): StepLine {
  const first = conditionsOf(
    step,
    "gate",
    "judge",
    "review",
    "approve",
    "protect",
  ).find((condition) => !isPassed(condition));
  switch (first?.type) {
    case "judge":
      return judging(context, step, first);
    case "review":
      return reviewing(context, step);
    case "protect":
      return first.approval?.asked || first.sha
        ? protecting(context, step, first, "agree")
        : doing(context, step, "askApproval");
    case "approve":
      return agreeing(first);
    // 要先符合的由平台查，不是等人
    default:
      return doing(context, step);
  }
}

/** 正在走的一步，現在在等什麼 */
export function lineOf(context: StatusContext, step: CardStep): StepLine {
  const { decision, stopped, auto, phase } = step;
  if (step.kind === "decision" && decision && !stopped)
    return choosing(context, step, decision);
  if (step.version !== 2)
    return step.status === "review"
      ? reviewing(context, step)
      : doing(context, step);
  if (stopped)
    return {
      kind: "stopped",
      reason: cut(stopped.reason),
      stoppedBy: idOf(stopped.by),
    };
  const blocked = overLimit(context, step) ?? lacking(step);
  if (blocked) return blocked;
  const protect = conditionsOf(step, "protect").find(
    ({ state }) => state === "waiting",
  );
  if (protect?.held)
    return {
      kind: "held",
      reason: cut(protect.held.reason),
      stoppedBy: idOf(protect.held.by),
      waits: idsOf(protect.eligible),
    };
  if (auto) return automatic(context, auto);
  const todo = step.actions?.find(({ state }) => state !== "done");
  if (todo?.openId) return answering(todo);
  // 先同意才動手：交了版本或發了請示，就是等人同意
  if (!todo && protect && phase === "doing")
    return protect.approval?.asked === false && !protect.sha
      ? doing(context, step, "askApproval")
      : protecting(context, step, protect, "protect");
  if (todo || phase !== "pass") return doing(context, step);
  return passing(context, step);
}
