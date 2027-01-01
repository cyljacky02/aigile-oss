// 決策點現在的狀態：選了什麼、誰能選，和 AI 建議、AI 直接選、照規則選各走到哪
import type {
  Choice,
  DecisionState,
  Handoff,
  Seats,
  StepState,
} from "../flow-card-types.ts";
import { approvalActors, approvalSeats } from "../cards/flow-seats.ts";
import { parseValue } from "./flow-progress.ts";
import { descendants } from "../flow-rules.ts";
import {
  escalationOf,
  handledBy,
  type StateContext,
} from "./flow-state-context.ts";
import type { DecisionStep } from "../flow-types.ts";

const MINUTE_MS = 60_000;

const viewChoice = (choice: Choice, { nameOf }: StateContext) => ({
  optionId: choice.optionId,
  label: choice.label,
  by: nameOf(choice.by),
  at: choice.at,
  ...(choice.onBehalf ? { onBehalf: nameOf(choice.onBehalf) } : {}),
  ...(choice.reason ? { reason: choice.reason } : {}),
  ...(choice.proxy ? { proxy: true } : {}),
  ...(choice.jump ? { jump: true } : {}),
  ...(choice.suggested ? { suggested: choice.suggested } : {}),
  ...(choice.ai ? { ai: true } : {}),
  ...(choice.aiWas
    ? { aiWas: { ...choice.aiWas, label: choice.was || "" } }
    : {}),
  ...(choice.rules
    ? {
        rules: true,
        ruleIndex: choice.ruleIndex,
        ruleReason: choice.ruleReason,
      }
    : {}),
  ...(choice.rulesWas
    ? { rulesWas: { ...choice.rulesWas, label: choice.was || "" } }
    : {}),
});

/** 這一步最後一次還算數的某種事件 */
const lastOf = (
  kind: string,
  step: DecisionStep,
  { events, isLive }: StateContext,
  conditionId?: string,
) =>
  events.findLast(
    (event) =>
      event.ev === kind &&
      event.step_id === step.id &&
      (!conditionId || event.condition_id === conditionId) &&
      isLive(event),
  );

function suggestionOf(
  step: DecisionStep,
  context: StateContext,
): DecisionState["suggestion"] {
  const event = lastOf("suggest", step, context);
  if (!event) return null;
  const { optionId = "", label = "" } = parseValue<
    Pick<Choice, "optionId" | "label">
  >(event.value);
  const { by, at, reason } = handledBy(event, context);
  return { optionId, label, by, reason, at };
}

/** AI 直接選：叫它的那一刻開始等；沒選、說不確定、叫不醒就改請人 */
function aiTurn(
  step: DecisionStep,
  waiting: boolean,
  context: StateContext,
): { id: string | null; view: DecisionState["ai"] } {
  const setting = step.decision.ai;
  if (!setting) return { id: null, view: undefined };
  const { aiEligible, aiDown, now, nameOf } = context;
  const id = aiEligible([setting.who])[0] || null;
  const asked = lastOf("ask", step, context, "aichoose");
  const due = asked ? Date.parse(asked.at) + setting.waitMin * MINUTE_MS : null;
  const dueAt = due === null ? null : new Date(due).toISOString();

  const handoffOf = (): Handoff | null => {
    if (!waiting) return null;
    if (!id) return { why: "none" };
    const down = aiDown(id);
    if (down) return { why: down };
    const declined = lastOf("decline", step, context);
    if (declined)
      return {
        why: "declined",
        reason: declined.reason || "",
        at: declined.at,
      };
    return due !== null && dueAt !== null && now >= due
      ? { why: "late", at: dueAt }
      : null;
  };
  const handoff = handoffOf();
  return {
    id,
    view: {
      who: id ? nameOf(id) : null,
      waitMin: setting.waitMin,
      since: asked?.at || null,
      due: dueAt,
      turn: waiting && !!id && !handoff,
      handoff,
    },
  };
}

export function decisionState(
  step: DecisionStep,
  depsOk: boolean,
  context: StateContext,
): StepState {
  const { flow, choices, delegations, me, may, nameOf } = context;
  const { decision } = step;
  const choice = choices.get(step.id);
  const escalation = escalationOf(context, step.id, "sys");
  const stop = escalation?.ev === "stop" ? escalation : null;
  const open = depsOk && !stop;
  const waiting = open && !choice;

  // 改選不能由代理人做
  const actors = approvalActors(
    context.eligible(decision.who),
    [],
    choice ? {} : delegations,
  );
  const seats: Seats = approvalSeats(actors, [], me, nameOf);
  const isPerson = me?.kind === "human";
  const isMine = isPerson && seats.choices.length > 0;
  const proxy = isPerson && !isMine && !!may.manage;
  const ai = aiTurn(step, waiting, context);
  const isAiTurn = !!ai.view?.turn && me?.kind === "ai" && me.id === ai.id;

  const { suggest, rules } = decision;
  const suggesters = suggest ? context.aiEligible([suggest]) : [];
  const isSuggester = me?.kind === "ai" && suggesters.includes(me.id);
  const isDone = !!choice && depsOk;
  return {
    status: isDone ? "done" : stop ? "stuck" : null,
    kind: "decision",
    phase: isDone ? "done" : "choose",
    when: step.when,
    conditions: [],
    mark: false,
    decision: {
      options: decision.options,
      who: seats.eligible,
      choices: seats.choices,
      ...(seats.delegates ? { delegates: seats.delegates } : {}),
      chosen: choice ? viewChoice(choice, context) : null,
      suggestion: suggestionOf(step, context),
      ...(suggest
        ? { suggester: suggest, suggesters: suggesters.slice(0, 1) }
        : {}),
      open,
      canChoose: open && (isMine || proxy || isAiTurn),
      proxy,
      needsReason: !!choice || proxy || isAiTurn,
      canSuggest: waiting && isSuggester,
      range: [...descendants(flow, step.id)],
      ...(ai.view ? { ai: ai.view } : {}),
      ...(rules
        ? {
            rules: {
              fallback: rules.fallback,
              count: rules.items.length,
              unmatched: waiting && rules.fallback.kind === "human",
            },
          }
        : {}),
    },
    ...(stop ? { stopped: handledBy(stop, context) } : {}),
  };
}
