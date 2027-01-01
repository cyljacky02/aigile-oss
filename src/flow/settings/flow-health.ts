// 流程健康檢查：存檔時提醒哪裡會卡住、退回會退到哪，不擋存檔
import { backOf } from "../state/flow-back.ts";
import { ancestors, hasV2, isDecision, isV2, runs } from "../flow-rules.ts";
import type { CardSize } from "../flow-card-types.ts";
import { ITEM_NAMES } from "../text/flow-text-items.ts";
import type {
  Back,
  DecisionStep,
  Flow,
  HandInItem,
  NewStep,
  Step,
  Who,
} from "../flow-types.ts";

export interface HealthWarning {
  code: string;
  stepId: string;
  message: string;
  conditionId?: string;
  /** 決策點的哪一塊 */
  rid?: string;
  /** 少了哪一樣 */
  key?: string;
  label?: string;
  /** 同時做或後面的這一步才會交 */
  sideId?: string;
  actionId?: string;
}

const SIZES: CardSize[] = [
  { size: "major", touchesDb: false },
  { size: "major", touchesDb: true },
  { size: "minor", touchesDb: false },
  { size: "minor", touchesDb: true },
];

/** 這一步做完會不會有這樣東西 */
function provides(step: Step, item: HandInItem): boolean {
  const handsIn =
    isV2(step) &&
    step.conditions.pass.some(
      (condition) =>
        condition.type === "check" &&
        condition.items.some(
          ({ key, label }) =>
            key === item.key && (key !== "written" || label === item.label),
        ),
    );
  if (handsIn) return true;
  switch (item.key) {
    case "req":
      return (
        isV2(step) &&
        !!step.actions?.some((todo) => todo.type === "intake" || todo.restate)
      );
    case "sha":
      return step.completion === "shaReported" || step.action === "commit";
    case "diff":
      return step.completion === "diffUploaded";
    default:
      return false;
  }
}

/** 決策點每個答案都接到同樣的步驟 */
function sameAnswers(
  flow: Pick<Flow, "steps">,
  step: DecisionStep,
): HealthWarning[] {
  const options = step.decision?.options ?? [];
  const next = options.map((option) =>
    flow.steps
      .filter(
        (after) => isV2(after) && after.via?.[step.id]?.includes(option.id),
      )
      .map((after) => after.id)
      .join(),
  );
  const isSame =
    !options.some((option) => option.end) &&
    next.length > 1 &&
    next.every((ids) => ids === next[0]);
  if (!isSame) return [];
  return [
    {
      code: "sameAnswers",
      stepId: step.id,
      rid: "opts",
      message: `決策點「${step.name}」每個答案都直接往下，選哪個都一樣`,
    },
  ];
}

interface StepContext {
  flow: Pick<Flow, "steps">;
  step: NewStep;
  byId: Map<string, Step>;
  before: Step[];
  /** 會走到這一步的每一種卡，各走哪些步驟。有決策點就不算，所以是空的 */
  walks: Set<string>[];
}

/** 開始前要有的東西，前面有沒有步驟會交 */
function missingSource(
  { flow, step, before, walks }: StepContext,
  conditionId: string,
  item: HandInItem,
): HealthWarning[] {
  const label = item.key === "written" ? item.label : ITEM_NAMES[item.key];
  const at = { stepId: step.id, conditionId, key: item.key };
  const needs = `「${step.name}」開始前要有「${label}」`;
  const sources = before.filter((other) => provides(other, item));
  if (sources.length) {
    const canMiss = walks.some(
      (walked) => !sources.some((source) => walked.has(source.id)),
    );
    if (!canMiss) return [];
    const names = sources.map((source) => source.name).join("、");
    const message = `${needs}，但「${names}」不是這些卡都會走，會卡住`;
    return [{ code: "requireConditionalSource", ...at, message }];
  }
  const side = flow.steps.find(
    (other) => other.id !== step.id && provides(other, item),
  );
  return [
    {
      code: "requireNoSource",
      ...at,
      label,
      ...(side ? { sideId: side.id } : {}),
      message: side
        ? `${needs}，但交它的「${side.name}」不在它前面（同時做的等不到）`
        : `${needs}，但前面沒有步驟會交出`,
    },
  ];
}

/** 這一步的每個退回設定；整步共用的只算一個，記在同意那一條 */
function backsOf(step: NewStep): { back: Back; conditionId: string }[] {
  const { pass, back } = step.conditions;
  if (!back)
    return pass.flatMap((condition) =>
      "back" in condition && condition.back
        ? [{ back: condition.back, conditionId: condition.id }]
        : [],
    );
  const gates = pass.filter(({ type }) =>
    ["judge", "review", "approve"].includes(type),
  );
  const gate = gates.find(({ type }) => type === "approve") ?? gates[0];
  return gate ? [{ back: backOf(step), conditionId: gate.id }] : [];
}

/** 退回的那一步在後面，或有些卡不走 */
function badBack(
  { step, byId, before, walks }: StepContext,
  { back, conditionId }: { back: Back; conditionId: string },
): HealthWarning[] {
  const at = { stepId: step.id, conditionId };
  const target = back.to === "prev" ? undefined : byId.get(back.to);
  if (target && target.id !== step.id && !before.includes(target)) {
    const message = `「${step.name}」退回到後面的「${target.name}」，執行時會改成這一步重做`;
    return [{ code: "backToLater", ...at, message }];
  }
  const targets = target
    ? [target]
    : (step.dependsOn ?? []).flatMap((id) => byId.get(id) ?? []);
  // 前一步有好幾步時，走得到其中一步就好
  const skipped = targets.find(
    (candidate) =>
      !isDecision(candidate) &&
      walks.some((walked) => !targets.some(({ id }) => walked.has(id))),
  );
  if (!skipped) return [];
  const message = `「${step.name}」退回的「${skipped.name || skipped.id}」有些卡不走，那些卡會退到更前面會走的步驟`;
  return [{ code: "backToConditional", ...at, message }];
}

/** 一條流程本身的問題 */
export function health(flow: Pick<Flow, "steps">): HealthWarning[] {
  const byId = new Map(flow.steps.map((step) => [step.id, step]));
  const allWalks = flow.steps.some(isDecision)
    ? []
    : SIZES.map(
        (size) => new Set(flow.steps.filter(runs(size)).map((step) => step.id)),
      );
  return flow.steps.filter(isV2).flatMap((step) => {
    if (isDecision(step)) return sameAnswers(flow, step);
    const context: StepContext = {
      flow,
      step,
      byId,
      before: [...ancestors(flow, step.id)].flatMap((id) => byId.get(id) ?? []),
      walks: allWalks.filter((walked) => walked.has(step.id)),
    };
    const missing = step.conditions.before.flatMap(({ id, items }) =>
      items
        // 不是打字版的舊設定，自己取名的東西對不起來，不檢查
        .filter((item) => item.key !== "written" || step.text)
        .flatMap((item) => missingSource(context, id, item)),
    );
    const backs = backsOf(step).flatMap((back) => badBack(context, back));
    return [...missing, ...backs];
  });
}

interface Roster {
  /** 擔任這個角色的人類 */
  humansInRole?: (role: string) => readonly string[];
  /** 專案負責人 */
  leads?: readonly string[];
}

/** 每條流程的問題，加上要看名單才知道的：沒有人能回答、同意的人不夠 */
export function flowHealth(
  definition: { flows?: readonly Flow[] },
  { humansInRole = () => [], leads = [] }: Roster = {},
): (HealthWarning & { flowId: string })[] {
  const canAnswer = (who: Who) => {
    if (who.kind === "role") return humansInRole(who.id).length > 0;
    return who.kind !== "lead" || leads.length > 0;
  };
  const approversOf = (who: Who): readonly string[] => {
    if (who.kind === "role") return humansInRole(who.id);
    return who.kind === "lead" ? leads : [who.id || "requester"];
  };

  const nobodyAnswers = (flowId: string, step: NewStep) =>
    (step.actions ?? []).flatMap((todo) => {
      const lists =
        todo.type === "ask" ? [todo.who, todo.confirm] : [todo.confirm];
      const name = todo.type === "ask" ? "先問問題" : "收件整理";
      return lists
        .filter((list) => list && !list.some(canAnswer))
        .map(() => ({
          code: "actionNobody",
          flowId,
          stepId: step.id,
          actionId: todo.id,
          message: `「${step.name}」的「${name}」現在沒有人能回答或確認（角色只算擔任的人類）`,
        }));
    });
  const tooFewApprovers = (flowId: string, step: NewStep) =>
    step.conditions.pass.flatMap((condition) => {
      if (condition.type !== "approve") return [];
      const have = new Set(condition.who.flatMap(approversOf)).size;
      const need = condition.mode === "count" ? (condition.count ?? 0) : 1;
      if (have >= need) return [];
      return [
        {
          code: "backWithoutGate",
          flowId,
          stepId: step.id,
          conditionId: condition.id,
          message: `「${step.name}」要人點頭，但現在${have ? `只有 ${have} 位` : "沒有"}人能按（角色只算擔任的人類）`,
        },
      ];
    });

  return (definition.flows ?? [])
    .filter(hasV2)
    .flatMap((flow) => [
      ...health(flow).map((warning) => ({ ...warning, flowId: flow.id })),
      ...flow.steps
        .filter(isV2)
        .flatMap((step) => [
          ...nobodyAnswers(flow.id, step),
          ...tooFewApprovers(flow.id, step),
        ]),
    ]);
}
