// 決策點「照規則選」：從上往下第一條符合的算，都不符合就用固定答案或交給人
import type {
  Choice,
  LockedVersion,
  StepEvent,
  StepMark,
} from "../flow-card-types.ts";
import {
  choicesOf,
  isLiveIn,
  isSha,
  parseValue,
  resetsOf,
} from "./flow-progress.ts";
import { isDecision } from "../flow-rules.ts";
import type {
  Flow,
  ItemKey,
  NewStep,
  RuleFallback,
  RuleTest,
} from "../flow-types.ts";

const ITEM_NAMES: Record<ItemKey, string> = {
  sha: "版本（SHA）",
  diff: "程式比較",
  tests: "測試報告",
  req: "確認過的需求",
  spec: "規格文件",
  link: "連結",
  written: "文字／文件",
  image: "圖片／截圖",
};

interface RulesInput {
  flow: Pick<Flow, "steps">;
  step: Pick<NewStep, "decision"> | null | undefined;
  cardType?: string;
  /** 卡片負責人的角色 */
  ownerRole?: string;
  hasAttachments?: boolean;
  hasImages?: boolean;
  marks?: Pick<StepMark, "step_id" | "sha">[];
  events?: StepEvent[];
  versions?: Pick<LockedVersion, "stepId" | "void">[];
}
export type RulesResult =
  | {
      matched: true;
      /** 第幾條，從 1 起 */
      index: number;
      ruleId: string;
      reason: string;
      optionId: string;
      label: string;
    }
  | {
      matched: false;
      fallback: RuleFallback;
      optionId?: string;
      label?: string;
      reason?: string;
    };

/** 那一步交了沒。版本也看標完成時帶的，需求也看鎖版 */
function hasHandedIn(
  { marks = [], events = [], versions = [] }: RulesInput,
  stepId: string,
  itemKey: ItemKey,
) {
  const isLive = isLiveIn(resetsOf(events).seq);
  const isReported = events.some((event) => {
    if (event.step_id !== stepId || event.ev !== "report" || !isLive(event))
      return false;
    const { key, ref, value } = parseValue<Record<string, string>>(event.value);
    const isItem = key === itemKey || (ref || "").split(":")[0] === itemKey;
    return isItem && !!String(value || "").trim();
  });
  if (isReported) return true;
  if (itemKey === "sha")
    return marks.some(({ step_id, sha }) => step_id === stepId && isSha(sha));
  return (
    itemKey === "req" &&
    versions.some((version) => !version.void && version.stepId === stepId)
  );
}

/** 符不符合，和給人看的原因 */
function runTest(
  test: RuleTest,
  input: RulesInput,
  choices: Map<string, Choice>,
): { isHit: boolean; reason: string } {
  const isNot = test.op === "isNot";
  const hasNone = test.op === "hasNone";
  const stepOf = (stepId: string) =>
    input.flow.steps.findLast(({ id }) => id === stepId);
  const compare = (name: string, wanted: string, value = "") => ({
    isHit: (value === wanted) !== isNot,
    reason: `${name}${isNot ? "不是" : "是"}「${wanted}」`,
  });
  switch (test.field) {
    case "cardType":
      return compare("卡片類型", test.value, input.cardType);
    case "ownerRole":
      return compare("負責人角色", test.value, input.ownerRole);
    case "attachments": {
      const isImage = test.kind === "image";
      const has = !!(isImage ? input.hasImages : input.hasAttachments);
      return {
        isHit: has !== hasNone,
        reason: `${hasNone ? "沒有" : "有"}${isImage ? "附圖片" : "附件"}`,
      };
    }
    case "stepHandin": {
      const name = stepOf(test.stepId)?.name || test.stepId;
      return {
        isHit: hasHandedIn(input, test.stepId, test.itemKey) !== hasNone,
        reason: `「${name}」${hasNone ? "沒交" : "有交"}${ITEM_NAMES[test.itemKey]}`,
      };
    }
    case "prevDecision": {
      const target = stepOf(test.stepId);
      const option = isDecision(target)
        ? target.decision.options.find(({ id }) => id === test.value)
        : undefined;
      const isChosen = choices.get(test.stepId)?.optionId === test.value;
      return {
        isHit: isChosen !== isNot,
        reason: `「${target?.name || test.stepId}」${isNot ? "沒選" : "選了"}「${option?.label || test.value}」`,
      };
    }
  }
}

/** 不是照規則選的決策點回 null */
export function evalDecisionRules(input: RulesInput): RulesResult | null {
  const decision = input.step?.decision;
  if (!decision?.rules) return null;
  const { items, fallback } = decision.rules;
  const labelOf = (optionId: string) =>
    decision.options.findLast(({ id }) => id === optionId)?.label || optionId;
  const choices = choicesOf(input.flow, input.events ?? []);
  for (const [position, { id, when, optionId }] of items.entries()) {
    const { isHit, reason } = runTest(when, input, choices);
    if (!isHit) continue;
    return {
      matched: true,
      index: position + 1,
      ruleId: id,
      reason,
      optionId,
      label: labelOf(optionId),
    };
  }
  if (fallback.kind === "human") return { matched: false, fallback };
  return {
    matched: false,
    fallback,
    optionId: fallback.optionId,
    label: labelOf(fallback.optionId),
    reason: "預設答案（規則都不符合）",
  };
}
