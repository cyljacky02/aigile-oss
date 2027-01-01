// 這一步過了之後會去哪：後面的決策點寫出每個答案各走哪些步驟
import type { CardSize, CardStep, StepEvent } from "../flow-card-types.ts";
import { clean, namesOf, quote } from "./flow-guide-text.ts";
import { choicesOf } from "./flow-progress.ts";
import {
  descendants,
  isDecision,
  isV2,
  pathState,
  type ChosenOptions,
  type PathState,
} from "../flow-rules.ts";
import type {
  DecisionOption,
  DecisionStep,
  Flow,
  Owner,
  Step,
} from "../flow-types.ts";

const LEADS = "專案負責人";
const SHOWN_STEPS = 5;

export interface Route {
  /** 卡片鎖的流程 */
  flow: Pick<Flow, "name" | "steps">;
  steps: CardStep[];
  events: StepEvent[];
  size?: CardSize;
  leads: { name: string }[];
}
const stateOf = ({ steps }: Route, id: string) =>
  steps.find(({ stepId }) => stepId === id);

const aiOf = ({ kind, id }: Owner) =>
  kind === "role" ? `${clean(id, 12)} 的 AI` : "指定的 AI";
/** 這個決策點由誰選 */
function chooserText(route: Route, { id, decision }: DecisionStep) {
  const state = stateOf(route, id)?.decision;
  const humans = namesOf(state?.who) || namesOf(route.leads) || LEADS;
  const { ai, rules, suggest } = decision;
  const suggestText = suggest
    ? `，${aiOf(suggest)}可先建議、人按了才算`
    : ai || rules
      ? ""
      : "，AI 不用建議";
  if (rules) {
    const otherwise =
      rules.fallback?.kind === "option" ? "走預設答案" : `改請 ${humans}`;
    return `由平台照規則選（都不符合時${otherwise}）${suggestText}`;
  }
  if (!ai) return `由 ${humans} 選${suggestText}`;
  const who = state?.ai?.who ? clean(state.ai.who.name, 20) : aiOf(ai.who);
  return `由 ${who} 直接選（沒辦法時改請 ${humans}）${suggestText}`;
}
/** 走到底：後面沒有還在等的步驟，也沒有下一個決策點 */
const isEnd = (route: Route, next: Step[], states: Map<string, PathState>) =>
  !next.some(({ id }) => states.get(id) === "open") &&
  !route.flow.steps.some(({ id }) => states.get(id) === "wait");
function answerText(
  route: Route,
  decision: DecisionStep,
  { id, label, end }: DecisionOption,
  before: ChosenOptions,
  later: Set<string>,
) {
  const states = pathState(route.flow, {
    choice: { ...before, [decision.id]: id },
    closed: () => true,
    size: route.size,
  });
  const next = route.flow.steps.filter(
    (step) =>
      later.has(step.id) &&
      ["done", "open"].includes(states.get(step.id) ?? ""),
  );
  if (!next.length) return `${quote(label)}→${end ? "結束" : "直接往下"}`;
  const names = next
    .slice(0, SHOWN_STEPS)
    .map((step) => `${isDecision(step) ? "再問" : ""}${quote(step.name)}`);
  const more = next.length > SHOWN_STEPS ? "…" : "";
  const ending = end || isEnd(route, next, states) ? "→結束" : "";
  return `${quote(label)}→${names.join("→")}${more}${ending}`;
}
function branchText(route: Route, decision: DecisionStep) {
  const later = descendants(route.flow, decision.id);
  const chosen = [...choicesOf(route.flow, route.events)]
    .filter(([id]) => !later.has(id))
    .map(([id, { optionId }]) => [id, optionId]);
  const before: ChosenOptions = Object.fromEntries(chosen);
  const answers = decision.decision.options.map((option) =>
    answerText(route, decision, option, before, later),
  );
  return `決策點${quote(decision.name)}${chooserText(route, decision)}：${answers.join("，")}`;
}

const kindName = (step: Step) => {
  if (isDecision(step)) return "決策點";
  return isV2(step) && step.auto ? "自動步驟" : "";
};
/** 接下來會去哪 */
export function nextLines(route: Route, { stepId }: CardStep): string[] {
  const { steps } = route.flow;
  const step = steps.find(({ id }) => id === stepId);
  if (!step) return [];
  if (isDecision(step)) return [branchText(route, step)];
  const next = steps.filter(
    ({ id, dependsOn }) =>
      dependsOn?.includes(stepId) && !stateOf(route, id)?.branch,
  );
  if (!next.length) return [`${quote(step.name)}做完就走完`];
  return next.flatMap((after) => {
    const waiting = after.dependsOn
      .filter((id) => id !== stepId)
      .map((id) => stateOf(route, id))
      .filter(
        (state) => !["done", "skipped", "notRun"].includes(state?.status ?? ""),
      )
      .map((state) => quote(state?.name));
    const wait = waiting.length ? `（還要等${waiting.join("、")}）` : "";
    const line = `${quote(step.name)}過了→${kindName(after)}${quote(after.name)}${wait}`;
    return isDecision(after) ? [line, branchText(route, after)] : [line];
  });
}
