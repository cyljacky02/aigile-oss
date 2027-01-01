// 存檔時檢查新格式的一步，回傳要存的欄位。名稱、負責人、審查、同意這些新舊共用的由 flow-check.ts 檢查
import { validateActions } from "../questions/flow-questions-input.ts";
import { readAuto, readHooks } from "./flow-step-auto.ts";
import {
  readBefore,
  readStepBack,
  readTrouble,
} from "./flow-step-conditions.ts";
import { readDecision } from "./flow-step-decision.ts";
import {
  isMissing,
  isOneOf,
  readInput,
  type Input,
  type StepRules,
} from "./flow-step-input.ts";
import { readLines } from "./flow-step-lines.ts";
import { readVia } from "./flow-step-links.ts";
import { readPass } from "./flow-step-pass.ts";
import type {
  Check,
  Conditions,
  NewStep,
  StepText,
  StepTodo,
  When,
} from "../flow-types.ts";

type Extras = Pick<NewStep, "via" | "kind" | "decision" | "auto" | "hooks">;
export interface CheckedStep {
  when: When;
  conditions: Conditions;
  actions: StepTodo[];
  /** 審查條件送來的原樣，還沒檢查 */
  reviewRaw: Input | null;
  text: StepText | null;
  /** 決策點、自動步驟、通知、線 */
  more: Extras;
}

export function validateV2Step(step: Input, rules: StepRules): CheckedStep {
  const check: Check = rules.check;
  const when = step.when ?? "always";
  check(
    isOneOf(when, ["always", "major", "minor", "db"]),
    'Unknown step "when" (always, major, minor, db)',
  );
  const input = readInput(step.conditions ?? {}, check);
  // 條件和做法的代號放在一起比，不能重複
  const ids = new Set<string>();
  const before = readBefore(input.before, ids, rules);
  const { pass, review } = readPass(input.pass, step, ids, rules);
  const trouble = readTrouble(input.trouble, rules);
  const actions: StepTodo[] = validateActions(step.actions, { ...rules, ids });
  const back = readStepBack(input.back, rules);
  const text: StepText | null = isMissing(step.text)
    ? null
    : { v: 1, lines: readLines(step.text, check) };
  const conditions: Conditions = {
    before,
    pass,
    ...(back ? { back } : {}),
    ...(trouble ? { trouble } : {}),
  };
  const more = readExtras(
    step,
    conditions,
    !!actions.length || !!review,
    rules,
  );
  return { when, conditions, actions, reviewRaw: review, text, more };
}

/** hasOthers：有做法或審查條件 */
function readExtras(
  step: Input,
  { before, pass }: Conditions,
  hasOthers: boolean,
  rules: StepRules,
): Extras {
  const check: Check = rules.check;
  const isDecision = step.kind === "decision";
  check(isMissing(step.kind) || isDecision, "Unknown step kind");
  check(!(isDecision && step.auto), "A decision cannot be automatic");
  const extras: Extras = {};
  if (!isMissing(step.via)) {
    const via = readVia(step, check);
    if (Object.keys(via).length) extras.via = via;
  }
  if (isDecision) {
    const hasConditions = !!before.length || !!pass.length || hasOthers;
    extras.kind = "decision";
    extras.decision = readDecision(step, hasConditions, rules);
  } else check(isMissing(step.decision), "Only a decision has answers");
  if (!isMissing(step.auto))
    extras.auto = readAuto(step, pass, hasOthers, rules);
  if (!isMissing(step.hooks)) {
    const hooks = readHooks(step.hooks, rules);
    if (hooks.length) extras.hooks = hooks;
  }
  return extras;
}
