// 專案的流程設定怎麼用：哪種卡走哪條流程、誰做、有沒有流程沒人走到。不碰資料庫
import { hasV2 } from "./flow-rules.ts";
import type {
  Flow,
  FlowDefinition,
  NewStep,
  Owner,
  Step,
  StepAction,
} from "./flow-types.ts";

/** 流程可以套用的卡片類型；決策、人類紀錄不走流程 */
export const FLOW_CARD_TYPES = ["工作", "阻塞"] as const;
/** 平台看結果就知道做完沒的，不能手動標 */
export const BUILTIN_COMPLETION = ["diffUploaded"];
/** 完成、跳過的條件用自己寫的文字 */
export const WRITTEN = "written";
/** 平台的動作：順序固定、一般成員不能改 */
export const SYSTEM_ACTIONS = new Set<string>([
  "develop",
  "commit",
  "pushBranch",
  "pushMain",
  "migrate",
  "deploy",
] satisfies StepAction[]);
/** 整批一起做的動作 */
const BATCH = new Set<string>([
  "integrate",
  "pushMain",
  "migrate",
  "deploy",
] satisfies StepAction[]);
export const isBatchAction = (action: string) => BATCH.has(action);

export const flowKey = (project: string) => `workflow:${project}`;
/** 專案開了新版流程沒 */
export const settingKey = (project: string) => `flowV2:${project}`;

export const emptyWorkflow = (project: string): FlowDefinition => ({
  project,
  revision: 0,
  mode: "auto",
  flows: [],
  repositories: [],
});

export const ownersOf = (
  step: Pick<Step, "assignee" | "assignees"> | null | undefined,
): Owner[] => {
  if (Array.isArray(step?.assignees) && step.assignees.length)
    return step.assignees;
  return step?.assignee ? [step.assignee] : [];
};

/** 只看流程自己的 cardTypes、isDefault */
export function selectWorkflow(
  definition: Pick<FlowDefinition, "mode" | "flows">,
  type: string,
  emergency = false,
): Flow | null {
  if (definition.mode !== "configured") return null;
  const flows = definition.flows.filter((flow) => flow.emergency === emergency);
  return (
    flows.find((flow) => flow.cardTypes.includes(type)) ??
    flows.find((flow) => flow.isDefault) ??
    null
  );
}
const isTypeSet = ({ typeDefaults }: FlowDefinition, type: string) =>
  Object.hasOwn(typeDefaults ?? {}, type);
/** 這種新卡會走的流程；null 是不走 */
function typeFlow(definition: FlowDefinition, type: string) {
  if (definition.mode !== "configured") return null;
  if (isTypeSet(definition, type)) return definition.typeDefaults![type];
  return selectWorkflow(definition, type)?.id ?? null;
}
export const typesInFlow = (definition: FlowDefinition) =>
  FLOW_CARD_TYPES.filter((type) => typeFlow(definition, type));

/** 做好了新版流程，卻沒有任何新卡會走。null：有卡會走，或每種都是刻意不走的 */
export function unusedFlows(definition: FlowDefinition) {
  const flows = newFlows(definition);
  const unset = FLOW_CARD_TYPES.filter((type) => !isTypeSet(definition, type));
  return flows.length && unset.length && !typesInFlow(definition).length
    ? { flows, unset }
    : null;
}
/** 平常會走的新版流程，不含緊急的 */
export const newFlows = ({ flows }: Pick<FlowDefinition, "flows">) =>
  flows.filter((flow) => !flow.emergency && hasV2(flow));

const without = (value: object, names: string[]) =>
  Object.fromEntries(
    Object.entries(value).filter(([name]) => !names.includes(name)),
  );
/** 只差在名稱、誰做、打的字、誰來選：已經在走的卡可以直接換上，不用重走 */
export function compatibleFlowSettings(
  previous: Pick<Flow, "steps"> | null,
  next: Pick<Flow, "steps"> | null,
) {
  const mustMatch = (flow: Pick<Flow, "steps"> | null) =>
    JSON.stringify(
      (flow?.steps ?? []).map((step) => {
        const { decision, conditions }: Partial<NewStep> = step;
        const changeable = ["name", "assignee", "assignees", "text"];
        return {
          ...without(step, [...changeable, "decision", "conditions"]),
          decision: decision && without(decision, ["who"]),
          conditions,
        };
      }),
    );
  return mustMatch(previous) === mustMatch(next);
}
