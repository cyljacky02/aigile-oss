// 檢查一步的條件：開始前要有、要交的東西、退回、沒動就提醒。做完要過的見 flow-step-pass.ts
import {
  CONDITION_ID,
  STEP_ID,
  isInput,
  isList,
  isMissing,
  isOneOf,
  isText,
  isUnique,
  isWithin,
  readInput,
  readWho,
  trimmed,
  type StepRules,
} from "./flow-step-input.ts";
import { MAX_REPORT_DOCS } from "../state/flow-report-images.ts";
import type {
  Back,
  Check,
  HandInItem,
  ItemKey,
  OnMissing,
  RequireCondition,
  Timeout,
} from "../flow-types.ts";

const ITEM_KEYS: readonly ItemKey[] = [
  "sha",
  "diff",
  "tests",
  "req",
  "spec",
  "link",
  "written",
  "image",
];
/** 條件代號，一步裡不能重複；used 記已經用掉的 */
export function readId(value: unknown, used: Set<string>, check: Check) {
  check(
    isText(value, CONDITION_ID) && !used.has(value) && value !== "sys",
    "Condition id must be unique in the step (letters, digits, _ or -)",
  );
  used.add(value);
  return value;
}

// ---------- 要交的東西 ----------
function readItem(value: unknown, check: Check): HandInItem {
  const { key, label: rawLabel, minImages } = readInput(value, check);
  check(
    isOneOf(key, ITEM_KEYS),
    "Unknown item key (sha, diff, tests, req, spec, link, written, image)",
  );
  const label =
    isMissing(rawLabel) || rawLabel === "" ? null : trimmed(rawLabel);
  check(
    label === null || (label.length >= 1 && label.length <= 100),
    "Item label must be up to 100 characters",
  );
  check(key !== "written" || label, "A written item needs a label");
  const named = { key, ...(label ? { label } : {}) };
  if (key !== "image") {
    check(minImages === undefined, "minImages is only allowed for image items");
    return named;
  }
  const least = minImages ?? 1;
  check(isWithin(least, 1, MAX_REPORT_DOCS), "Images required: 1 to 4");
  return { ...named, minImages: least };
}
export function readItems(value: unknown, check: Check): HandInItem[] {
  check(isList(value, 1, 20), "Condition items: 1 to 20");
  const items = value.map((item) => readItem(item, check));
  const fixed = items.filter(({ key }) => key !== "written");
  check(items.length - fixed.length <= 10, "Up to 10 written items");
  check(isUnique(fixed.map(({ key }) => key)), "Duplicate item key");
  return items;
}
export function readOnMissing(value: unknown, check: Check): OnMissing {
  const onMissing = value ?? "block";
  check(
    isOneOf(onMissing, ["block", "back", "owner"]),
    "onMissing must be block, back or owner",
  );
  return onMissing;
}

export function readBefore(
  value: unknown,
  used: Set<string>,
  rules: StepRules,
): RequireCondition[] {
  const check: Check = rules.check;
  const list = value ?? [];
  check(isList(list, 0, 10), "Up to 10 conditions before start");
  return list.map((item) => {
    const condition = readInput(item, check);
    check(
      condition.type === "require",
      'Conditions before start must be "require"',
    );
    return {
      id: readId(condition.id, used, check),
      type: "require",
      items: readItems(condition.items, check),
      onMissing: readOnMissing(condition.onMissing, check),
    };
  });
}

// ---------- 退回 ----------
const readEscalate = (value: unknown, rules: StepRules) =>
  value ? { escalate: readWho(value, rules) } : {};
/** 單一條件自己的退回：1～5 次，沒寫是 2 */
export function readConditionBack(
  value: unknown,
  rules: StepRules,
): Back | null {
  if (isMissing(value)) return null;
  const back = readInput(value, rules.check);
  const to = back.to ?? "prev";
  const max = back.max ?? 2;
  rules.check(isText(to, STEP_ID), 'Back "to" must be prev or a step id');
  rules.check(isWithin(max, 1, 5), "Back max must be 1 to 5");
  return { to, max, ...readEscalate(back.escalate, rules) };
}
/** 打字版整步共用的退回：1～20 次，沒寫是不限 */
export function readStepBack(value: unknown, rules: StepRules): Back | null {
  if (isMissing(value)) return null;
  const back = readInput(value, rules.check);
  const { to = "prev", max = null } = back;
  rules.check(isText(to, STEP_ID), 'Back "to" must be prev or a step id');
  rules.check(
    max === null || isWithin(max, 1, 20),
    "Back max must be 1 to 20, or empty for no limit",
  );
  return { to, max, ...readEscalate(back.escalate, rules) };
}

// ---------- 沒動就提醒 ----------
const isHours = (value: unknown): value is number => isWithin(value, 1, 720);
const isReminder = (value: unknown): value is { hours: number; who: unknown } =>
  isInput(value) && isHours(value.hours) && !!value.who;
export function readTrouble(
  value: unknown,
  rules: StepRules,
): { timeout: Timeout } | null {
  const check: Check = rules.check;
  if (isMissing(value)) return null;
  const trouble = readInput(value, check);
  if (!trouble.timeout) return null;
  const { hours, after, notify, then } = readInput(trouble.timeout, check);
  const second = isReminder(then) ? then : null;
  const wait = isHours(hours)
    ? { hours }
    : hours === undefined && isOneOf(after, ["4h", "12h", "1d", "3d"])
      ? { after }
      : null;
  check(wait, "Timeout must be 4h, 12h, 1d or 3d, or 1 to 720 hours");
  check(
    !then || second,
    "The second reminder needs hours (1 to 720) and someone",
  );
  return {
    timeout: {
      ...wait,
      ...(notify ? { notify: readWho(notify, rules) } : {}),
      ...(second
        ? { then: { hours: second.hours, who: readWho(second.who, rules) } }
        : {}),
    },
  };
}
