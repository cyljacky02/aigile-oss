// 檢查決策點：誰選、有哪些答案、要不要 AI 建議、AI 直接選或照規則選（最多一種）
import {
  CONDITION_ID,
  isList,
  isMissing,
  isOneOf,
  isOwner,
  isText,
  isUnique,
  isWithin,
  readInput,
  readWho,
  trimmed,
  whoKey,
  type Input,
  type StepRules,
} from "./flow-step-input.ts";
import type {
  Check,
  Decision,
  DecisionOption,
  DecisionRule,
  Owner,
  RuleFallback,
  RuleTest,
} from "../flow-types.ts";

/** 答案代號的格式跟條件代號一樣 */
export const OPTION_ID = CONDITION_ID;

function readSuggest(value: unknown, rules: StepRules): Owner | null {
  if (isMissing(value)) return null;
  const who = readWho(value, rules);
  rules.check(isOwner(who), "Suggest must be one AI or a role");
  return who;
}
/** AI 直接選；沒寫等多久是 10 分鐘 */
function readAi(
  value: unknown,
  hasSuggest: boolean,
  rules: StepRules,
): Decision["ai"] | null {
  if (isMissing(value)) return null;
  const check: Check = rules.check;
  const ai = readInput(value, check);
  const who = readWho(ai.who, rules);
  const waitMin = ai.waitMin ?? 10;
  check(isOwner(who), "The choosing AI must be one AI or a role");
  check(
    who.kind !== "person" || !rules.humans.has(who.id),
    "The choosing AI must be an AI, not a person",
  );
  check(isWithin(waitMin, 1, 1440), "waitMin must be 1 to 1440 minutes");
  check(!hasSuggest, 'Pick either "AI suggests" or "AI chooses", not both');
  return { who, waitMin };
}

// ---------- 照規則選 ----------
const RULE_FIELDS: readonly RuleTest["field"][] = [
  "cardType",
  "ownerRole",
  "attachments",
  "stepHandin",
  "prevDecision",
];
function readTest(value: unknown, check: Check): RuleTest {
  const test = readInput(value, check);
  const { field } = test;
  check(isOneOf(field, RULE_FIELDS), "Unknown rule field");
  const isHaving = field === "attachments" || field === "stepHandin";
  const op = test.op || (isHaving ? "has" : "is");
  check(
    isOneOf(op, ["is", "isNot", "has", "hasNone"]),
    "Unknown rule operator",
  );
  const stepId = trimmed(test.stepId);
  switch (field) {
    case "cardType":
    case "ownerRole": {
      const text = trimmed(test.value);
      check(
        text && typeof test.value === "string" && test.value.length <= 40,
        "Rule value required",
      );
      return { field, op, value: text };
    }
    case "attachments": {
      const kind = test.kind || "any";
      check(
        isOneOf(kind, ["any", "image"]),
        "Attachment kind must be any or image",
      );
      return { field, op, kind };
    }
    case "stepHandin": {
      const { itemKey } = test;
      check(stepId, "Rule stepId required");
      check(
        isOneOf(itemKey, [
          "sha",
          "diff",
          "tests",
          "req",
          "spec",
          "link",
          "written",
        ]),
        "Unknown hand-in item",
      );
      return { field, op, stepId, itemKey };
    }
    case "prevDecision":
      check(stepId, "Rule decision stepId required");
      check(isText(test.value, OPTION_ID), "Rule decision answer required");
      return { field, op, stepId, value: test.value };
  }
}
function readRule(value: unknown, check: Check): DecisionRule {
  const { id, when, optionId } = readInput(value, check);
  check(isText(id, CONDITION_ID), "Rule id: letters, digits, _ or -");
  const test = readTest(when, check);
  check(isText(optionId, OPTION_ID), "Rule answer required");
  return { id, when: test, optionId };
}
function readFallback(value: unknown, check: Check): RuleFallback {
  const { kind, optionId } = readInput(value, check);
  check(isOneOf(kind, ["human", "option"]), "Fallback must be human or option");
  if (kind === "human") return { kind };
  check(isText(optionId, OPTION_ID), "Fallback answer required");
  return { kind, optionId };
}
/** 從上往下第一條符合的算；都不符合給人選，或用固定答案 */
function readRules(
  value: unknown,
  hasOtherChooser: boolean,
  check: Check,
): Decision["rules"] | null {
  if (isMissing(value)) return null;
  const rules = readInput(value, check);
  check(!hasOtherChooser, "Pick only one chooser mode");
  check(isList(rules.items, 1, 10), "Add 1 to 10 rules");
  const items = rules.items.map((item) => readRule(item, check));
  check(isUnique(items.map(({ id }) => id)), "Duplicate rule id");
  return { items, fallback: readFallback(rules.fallback, check) };
}

function readOptions(value: unknown, check: Check): DecisionOption[] {
  check(isList(value, 2, 10), "A decision needs 2 to 10 answers");
  const options = value.map((item) => {
    const { id, label: rawLabel, end } = readInput(item, check);
    check(isText(id, OPTION_ID), "Answer id: letters, digits, _ or -");
    const label = trimmed(rawLabel);
    check(
      label.length >= 1 && label.length <= 30,
      "Answer must be 1 to 30 characters",
    );
    return { id, label, end: end === true };
  });
  check(
    isUnique(options.map(({ id }) => id)) &&
      isUnique(options.map(({ label }) => label)),
    "Duplicate answer",
  );
  return options;
}

/** 決策點只有選答案，不能再有別的條件 */
export function readDecision(
  step: Input,
  hasConditions: boolean,
  rules: StepRules,
): Decision {
  const check: Check = rules.check;
  const decision = readInput(step.decision, check);
  check(
    step.action === "custom" && rules.scope === "card",
    "A decision must be a custom per-card step",
  );
  check(
    (step.when ?? "always") === "always",
    "A decision applies to every card",
  );
  check(!hasConditions && !step.review, "A decision has no other conditions");
  check(isList(decision.who, 1, 20), "Pick 1 to 20 people to decide");
  const who = decision.who.map((item) => readWho(item, rules));
  check(isUnique(who.map(whoKey)), "Duplicate decider");
  const suggest = readSuggest(decision.suggest, rules);
  const ai = readAi(decision.ai, !!suggest, rules);
  const chooser = readRules(decision.rules, !!suggest || !!ai, check);
  const options = readOptions(decision.options, check);
  if (chooser) {
    const { items, fallback } = chooser;
    const isKnown = (optionId: string) =>
      options.some(({ id }) => id === optionId);
    for (const { optionId } of items)
      check(isKnown(optionId), "Rule names an unknown answer");
    check(
      fallback.kind !== "option" || isKnown(fallback.optionId),
      "Fallback names an unknown answer",
    );
  }
  return {
    who,
    ...(suggest ? { suggest } : {}),
    ...(ai ? { ai } : {}),
    ...(chooser ? { rules: chooser } : {}),
    options,
  };
}
