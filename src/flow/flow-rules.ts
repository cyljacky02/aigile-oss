// 流程怎麼走：哪些步驟在前面、在後面，選了答案之後每一步能不能做，要到某一步得選哪些答案
import type { CardSize } from "./flow-card-types.ts";
import type { DecisionStep, NewStep, Step } from "./flow-types.ts";

/** 平台保護的動作：要先有人同意 */
export const PROTECT_ACTIONS: ReadonlySet<string> = new Set([
  "commit",
  "pushMain",
  "migrate",
  "deploy",
]);

type StepLike = { version?: unknown; kind?: unknown } | null | undefined;
/** 只看前後關係時需要的步驟內容 */
export type StepNode = Pick<Step, "id" | "dependsOn">;
export interface Graph<Node extends StepNode = StepNode> {
  steps: readonly Node[];
}

/** 新格式的步驟（version 2） */
export const isV2 = (step: StepLike): step is NewStep => step?.version === 2;
export const isDecision = (step: StepLike): step is DecisionStep =>
  step?.kind === "decision";
/** 流程裡有新格式的步驟 */
export const hasV2 = (
  flow: { steps?: readonly StepLike[] } | null | undefined,
): boolean => !!flow?.steps?.some(isV2);

/** 這張卡走不走這一步。舊格式的步驟每張都走 */
export const runs =
  (size: CardSize) =>
  (step: Step | undefined): boolean => {
    if (!isV2(step)) return true;
    switch (step.when || "always") {
      case "always":
        return true;
      case "db":
        return !!size.touchesDb;
      case "major":
        return size.size === "major";
      case "minor":
        return size.size === "minor";
      default:
        return false;
    }
  };

const byIdOf = <Node extends StepNode>(flow: Graph<Node>) =>
  new Map(flow.steps.map((step) => [step.id, step]));

/** 前面所有的步驟，含間接的 */
export function ancestors(flow: Graph, id: string): Set<string> {
  const byId = byIdOf(flow);
  const found = new Set<string>();
  const walk = (current: string) => {
    for (const before of byId.get(current)?.dependsOn ?? []) {
      if (found.has(before)) continue;
      found.add(before);
      walk(before);
    }
  };
  walk(id);
  return found;
}

/** 後面所有的步驟，含間接的 */
export const descendants = (flow: Graph, id: string): Set<string> =>
  new Set(
    flow.steps
      .filter((step) => ancestors(flow, step.id).has(id))
      .map((step) => step.id),
  );

/** dead 沒選到這條、skip 這種卡不走、wait 還沒輪到、open 可以做、done 做完 */
export type PathState = "dead" | "skip" | "wait" | "open" | "done";
/** 決策點 id → 選的答案 id */
export type ChosenOptions = Record<string, string | undefined>;
export interface PathOptions {
  choice?: ChosenOptions;
  /** 這一步做完或跳過了沒 */
  closed?: (id: string) => boolean;
  size?: CardSize;
}

/** 決策點 decisionId 選了哪幾個答案會走到 step */
const answersTo = (step: Step, decisionId: string): string[] =>
  (isV2(step) && step.via?.[decisionId]) || [];
const leadsTo = (step: Step, decisionId: string, choice: ChosenOptions) => {
  const chosen = choice[decisionId];
  return chosen !== undefined && answersTo(step, decisionId).includes(chosen);
};

/** 每一步現在的狀態。前面全部是 dead 才算 dead，有一條在等就等 */
export function pathState(
  flow: Graph<Step>,
  {
    choice = {},
    closed = () => false,
    size = { size: "major", touchesDb: false },
  }: PathOptions = {},
): Map<string, PathState> {
  const byId = byIdOf(flow);
  const states = new Map<string, PathState>();
  const walks = runs(size);
  const visiting = new Set<string>();

  /** 從 before 到 step 的這條線通不通 */
  const lineState = (step: Step, before: Step) => {
    const state = stateOf(before);
    if (state === "dead") return "dead";
    if (state === "wait" || state === "open") return "wait";
    if (!isDecision(before) || state === "skip") return "live";
    return leadsTo(step, before.id, choice) ? "live" : "dead";
  };
  const isDone = (step: Step) => {
    if (!isDecision(step)) return closed(step.id);
    const chosen = choice[step.id];
    return (
      !!chosen && step.decision?.options?.some((option) => option.id === chosen)
    );
  };
  const compute = (step: Step): PathState => {
    const lines = (step.dependsOn ?? []).flatMap((id) => {
      const before = byId.get(id);
      return before ? [lineState(step, before)] : [];
    });
    if (lines.length && lines.every((line) => line === "dead")) return "dead";
    if (lines.includes("wait")) return "wait";
    if (!walks(step)) return "skip";
    return isDone(step) ? "done" : "open";
  };
  const stateOf = (step: Step): PathState => {
    const known = states.get(step.id);
    if (known) return known;
    // 前後繞成一圈
    if (visiting.has(step.id)) return "wait";
    visiting.add(step.id);
    const state = compute(step);
    states.set(step.id, state);
    return state;
  };
  // 代號重複時以後面那個為準
  for (const { id } of flow.steps) {
    const step = byId.get(id);
    if (step) stateOf(step);
  }
  return states;
}

/** 要走到某一步，沿路每個決策點得選哪個答案。現在就通的路優先 */
export function routeTo(
  flow: Graph<Step>,
  id: string,
  choice: ChosenOptions = {},
  size?: CardSize,
): Record<string, string> {
  const byId = byIdOf(flow);
  const states = pathState(flow, { choice, closed: () => true, size });
  const route: Record<string, string> = {};
  const isAlive = (step: Step) => states.get(step.id) !== "dead";

  let current = byId.get(id);
  while (current) {
    const step: Step = current;
    const before = (step.dependsOn ?? []).flatMap(
      (beforeId) => byId.get(beforeId) ?? [],
    );
    const isOpen = (from: Step) =>
      isAlive(from) && (!isDecision(from) || leadsTo(step, from.id, choice));
    const from = before.find(isOpen) ?? before.find(isAlive) ?? before[0];
    if (!from) break;
    const answers = isDecision(from) ? answersTo(step, from.id) : [];
    const chosen = choice[from.id];
    const [first] = answers;
    if (first !== undefined) {
      const keep = chosen !== undefined && answers.includes(chosen);
      route[from.id] = keep ? chosen : first;
    }
    current = from;
  }
  return route;
}
