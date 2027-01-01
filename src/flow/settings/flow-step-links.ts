// 檢查步驟之間的關係：決策點的線、退回到哪、規則和「要先符合」指到的步驟在不在
import { isDecision, isV2 } from "../flow-rules.ts";
import { OPTION_ID } from "./flow-step-decision.ts";
import {
  STEP_ID,
  isList,
  isText,
  isUnique,
  readInput,
  type Input,
} from "./flow-step-input.ts";
import type {
  Check,
  DecisionStep,
  GateCondition,
  NewStep,
  Step,
} from "../flow-types.ts";

/** 一步自己的 via：前面的決策點 → 選了哪幾個答案會走到這裡 */
export function readVia(step: Input, check: Check): Record<string, string[]> {
  const before = (step.dependsOn || []) as string[]; // 現況：不是清單會變成 500
  const via: Record<string, string[]> = {};
  for (const [from, answers] of Object.entries(readInput(step.via, check))) {
    check(
      STEP_ID.test(from) && before.includes(from),
      "via must name a prerequisite of the step",
    );
    check(
      isList(answers, 1, 10) &&
        answers.every((answer) => isText(answer, OPTION_ID)) &&
        isUnique(answers),
      "via needs 1 to 10 answer ids",
    );
    via[from] = [...answers];
  }
  return via;
}

type Steps = ReadonlyMap<string, Step>;

/** 從決策點出來的線一定要寫是哪個答案，答案要存在 */
function checkVia(steps: Step[], byId: Steps, check: Check) {
  check(
    !steps.some(isDecision) || steps.every(isV2),
    "A workflow with decisions needs every step in the new format",
  );
  for (const step of steps)
    for (const beforeId of step.dependsOn) {
      const from = byId.get(beforeId);
      const answers = isV2(step) ? step.via?.[beforeId] : undefined;
      if (!isDecision(from)) {
        check(!answers, "via is only for prerequisites that are decisions");
        continue;
      }
      check(
        answers,
        "A step after a decision must say which answers lead to it (via)",
      );
      check(
        answers.every((answer) => hasOption(from, answer)),
        "via names an unknown answer",
      );
    }
}
const hasOption = ({ decision }: DecisionStep, optionId: string) =>
  decision.options.some(({ id }) => id === optionId);

function checkBack(step: NewStep, byId: Steps, check: Check) {
  const { pass, back: shared } = step.conditions;
  for (const condition of pass) {
    const to = "back" in condition ? condition.back?.to : undefined;
    check(
      !to || to === "prev" || (byId.has(to) && to !== step.id),
      "Back target must be another step in this workflow",
    );
  }
  // 打字版可以退回這一步重做
  check(
    !shared || shared.to === "prev" || byId.has(shared.to),
    "Back target must be a step in this workflow",
  );
}

function checkRules(step: DecisionStep, byId: Steps, check: Check) {
  for (const { when } of step.decision.rules?.items ?? []) {
    if (when.field !== "stepHandin" && when.field !== "prevDecision") continue;
    const target = byId.get(when.stepId);
    const isOther = !!target && target.id !== step.id;
    if (when.field === "stepHandin") {
      check(isOther && !isDecision(target), "Rule references a missing step");
      continue;
    }
    check(isOther && isDecision(target), "Rule references a missing decision");
    check(hasOption(target, when.value), "Rule references a deleted answer");
  }
}

const needsReview = (step: Step) =>
  !!step.review ||
  (isV2(step) && step.conditions.pass.some(({ type }) => type === "review"));
/** 指到的那一步要真的會審查，或真的是自動步驟 */
function checkGate(
  gate: GateCondition,
  step: NewStep,
  steps: Step[],
  check: Check,
) {
  const target = steps.find(({ id }) => id === gate.step);
  check(
    target && target.id !== step.id,
    "Gate must point to another step in this workflow",
  );
  if (gate.fact === "review")
    check(
      needsReview(target),
      'Gate "review passed" must point to a step that requires review',
    );
  else
    check(
      isV2(target) && target.auto,
      'Gate "succeeded" must point to an automatic step',
    );
}

/** 整條流程的步驟都讀完之後再檢查 */
export function validateV2Flow(steps: Step[], check: Check) {
  const byId = new Map(steps.map((step) => [step.id, step]));
  checkVia(steps, byId, check);
  for (const step of steps.filter(isV2)) {
    checkBack(step, byId, check);
    if (isDecision(step)) checkRules(step, byId, check);
    for (const condition of step.conditions.pass)
      if (condition.type === "gate") checkGate(condition, step, steps, check);
  }
}
