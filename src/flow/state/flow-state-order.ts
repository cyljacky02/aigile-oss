// 步驟照前後順序算；前面的線通不通，和這張卡為什麼不走這一步
import type { StepState } from "../flow-card-types.ts";
import { ancestors, isDecision, isV2 } from "../flow-rules.ts";
import type { StateContext } from "./flow-state-context.ts";
import type { NewStep, Step } from "../flow-types.ts";

/** 前面的排在前面 */
export function inOrder({ flow, byId }: StateContext): Step[] {
  const ordered: Step[] = [];
  const seen = new Set<string>();
  const visit = (id: string) => {
    const step = byId.get(id);
    if (seen.has(id) || !step) return;
    seen.add(id);
    for (const before of step.dependsOn || []) visit(before);
    ordered.push(step);
  };
  for (const { id } of flow.steps) visit(id);
  return ordered;
}

/**
 * 前面的線合起來：全部是死路（決策點沒選到）才是 dead，不擋後面；
 * 有一條還沒過就是 wait
 */
export function pathTo(
  step: Step,
  { byId, closed, dead, choices }: StateContext,
): "dead" | "wait" | "live" {
  const lines = (step.dependsOn || []).map((id) => {
    if (dead.has(id)) return "dead";
    if (!closed.has(id)) return "wait";
    if (!isDecision(byId.get(id))) return "live";
    const chosen = choices.get(id)?.optionId;
    const answers = (isV2(step) && step.via?.[id]) || [];
    return answers.some((answer) => answer === chosen) ? "live" : "dead";
  });
  if (lines.length && lines.every((line) => line === "dead")) return "dead";
  return lines.includes("wait") ? "wait" : "live";
}

export function unchosenState(step: Step, context: StateContext): StepState {
  const { flow, byId, dead, choices } = context;
  const before = ancestors(flow, step.id);
  const decisionId =
    (step.dependsOn || []).find((id) => !dead.has(id) && choices.has(id)) ||
    [...choices.keys()].findLast((id) => before.has(id) && !dead.has(id));
  const choice = decisionId && choices.get(decisionId);
  return {
    status: "notRun",
    branch: true,
    phase: "done",
    when: isV2(step) ? step.when : "always",
    notRun: choice
      ? `「${byId.get(decisionId)?.name}」選了「${choice.label}」，不走這一步`
      : "沒選到這條，不走這一步",
    conditions: [],
    mark: false,
  };
}
/** 只給大改、小改或動資料庫的卡走 */
export function wrongSizeState(
  step: NewStep,
  { size }: StateContext,
): StepState {
  const kind = size.size === "minor" ? "是小改" : "是大改";
  const database = size.touchesDb ? "、有動資料庫" : "、沒動資料庫";
  return {
    status: "notRun",
    phase: "done",
    when: step.when,
    notRun: `這張卡${kind}${database}，「${step.when}」不走這一步`,
    conditions: [],
  };
}
