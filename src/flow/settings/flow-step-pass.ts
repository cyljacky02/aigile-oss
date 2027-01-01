// 檢查「做完要過」的條件：要先符合、要交、檢查項目、要審查、要人同意
import {
  readConditionBack,
  readId,
  readItems,
  readOnMissing,
} from "./flow-step-conditions.ts";
import {
  STEP_ID,
  isInput,
  isKnownOwner,
  isList,
  isOneOf,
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
import { JUDGE_MODES } from "./flow-step-lines.ts";
import type {
  ApproveCondition,
  Back,
  Check,
  GateCondition,
  JudgeCondition,
  PassCondition,
  Who,
} from "../flow-types.ts";

/** 做完要過的固定照這個順序 */
const PASS_ORDER: readonly PassCondition["type"][] = [
  "gate",
  "check",
  "judge",
  "review",
  "approve",
];

function readGate(
  id: string,
  { fact, step: target }: Input,
  step: Input,
  check: Check,
): GateCondition {
  check(isOneOf(fact, ["review", "auto"]), "Gate fact must be review or auto");
  check(
    isText(target, STEP_ID) && target !== step.id,
    "Gate must point to another step",
  );
  check(
    (step.skipWhen ?? "never") === "never",
    "A step with gates cannot be skipped",
  );
  return { id, type: "gate", fact, step: target };
}

/** 最後勾的只能是人（或角色、專案負責人）；AI 判的只能是 AI 或角色 */
function readJudges(
  value: unknown,
  onlyHuman: boolean,
  rules: StepRules,
): Who[] {
  const check: Check = rules.check;
  check(value === undefined || isList(value, 0, 20), "Up to 20 judges");
  return (value ?? []).map((item) => {
    if (onlyHuman && isInput(item) && item.kind === "lead")
      return { kind: "lead" };
    check(
      isInput(item) &&
        isOneOf(item.kind, ["person", "role"]) &&
        typeof item.id === "string" &&
        isKnownOwner(item, rules),
      "Pick a person or a role",
    );
    const { kind, id } = item;
    check(
      kind !== "person" || rules.humans.has(id) === onlyHuman,
      onlyHuman ? "Only people can tick last" : "Pick an AI to judge",
    );
    return { kind, id };
  });
}
function readJudge(
  id: string,
  condition: Input,
  rules: StepRules,
): JudgeCondition {
  const check: Check = rules.check;
  const text = trimmed(condition.text);
  check(
    text && text.length <= 200,
    "Check item needs text (up to 200 characters)",
  );
  const { judge } = condition;
  check(
    isInput(judge) && isOneOf(judge.mode, JUDGE_MODES),
    "Unknown judge mode (human, ai, aiThenHuman, self)",
  );
  const { mode } = judge;
  const ai = readJudges(judge.ai, false, rules);
  const human = readJudges(judge.human, true, rules);
  check(
    !["human", "aiThenHuman"].includes(mode) || human.length,
    "Pick who ticks",
  );
  return {
    id,
    type: "judge",
    text,
    judge: {
      mode,
      ...(ai.length ? { ai } : {}),
      ...(human.length ? { human } : {}),
    },
  };
}

function readApprove(
  id: string,
  condition: Input,
  back: Back | null,
  rules: StepRules,
): ApproveCondition {
  const check: Check = rules.check;
  check(isList(condition.who, 1, 20), "Pick 1 to 20 approvers");
  const who = condition.who.map((item) => readWho(item, rules));
  check(isUnique(who.map(whoKey)), "Duplicate approver");
  check(
    who.every((one) => one.kind !== "person" || rules.humans.has(one.id)),
    "Only people can approve (pick a person or a role)",
  );
  // 只指名一個人，就是他同意
  const isOnePerson = who.length === 1 && who[0]?.kind === "person";
  const mode = isOnePerson ? "any" : (condition.mode ?? "any");
  check(
    isOneOf(mode, ["all", "any", "count"]),
    "Approve mode must be all, any or count",
  );
  const base = { id, type: "approve", who } as const;
  const backTo = back ? { back } : {};
  if (mode !== "count") return { ...base, mode, ...backTo };
  const { count } = condition;
  check(isWithin(count, 1, 20), "Approve count must be 1 to 20");
  return { ...base, mode, count, ...backTo };
}

/** review：送來的審查條件原樣交給審查設定的檢查，沒有是 null */
export function readPass(
  value: unknown,
  step: Input,
  used: Set<string>,
  rules: StepRules,
): { pass: PassCondition[]; review: Input | null } {
  const check: Check = rules.check;
  const list = (value ?? []) as unknown[]; // 現況：不是清單會變成 500
  // 平台保護由伺服器加，送來的不存
  const conditions = list.filter(
    (item) => !isInput(item) || item.type !== "protect",
  );
  check(conditions.length <= 20, "Up to 20 conditions after work");
  let review: Input | null = null;

  const readCondition = (item: unknown): PassCondition => {
    const condition = readInput(item, check);
    const { type } = condition;
    check(
      isOneOf(type, PASS_ORDER),
      "Unknown condition type (gate, check, judge, review, approve)",
    );
    const id = readId(condition.id, used, check);
    if (type === "gate") return readGate(id, condition, step, check);
    if (type === "check")
      return {
        id,
        type,
        items: readItems(condition.items, check),
        onMissing: readOnMissing(condition.onMissing, check),
      };
    if (type === "judge") return readJudge(id, condition, rules);
    const back = readConditionBack(condition.back, rules);
    if (type === "approve") return readApprove(id, condition, back, rules);
    check(rules.scope === "card", "Only per-card steps can require review");
    check(!review, "Only one review condition per step");
    review = condition;
    return { id, type, ...(back ? { back } : {}) };
  };
  const pass = conditions
    .map(readCondition)
    .sort((a, b) => PASS_ORDER.indexOf(a.type) - PASS_ORDER.indexOf(b.type));
  return { pass, review };
}
