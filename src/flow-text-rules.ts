// 讀一行流程文字是哪一種規則，寫進結果；寫得不對的記成要人看一下
import { hasHuman, whyNotHuman } from "./flow-mentions.ts";
import {
  isKnownItem,
  itemFrom,
  splitItems,
  TEXT_LIMITS,
} from "./flow-text-items.ts";
import {
  AS_CHECK,
  hasBadMention,
  isCount,
  mark,
  problem,
  whoIn,
  type RuleLine,
} from "./flow-text-line.ts";
import type { TextFix } from "./flow-text-parse.ts";
import { PATTERNS } from "./flow-text-patterns.ts";
import {
  readApprove,
  readAsk,
  readIntake,
  readWhen,
  readWho,
} from "./flow-text-people.ts";

// ---------- 要有、要交 ----------
/** 從原文讀，名稱裡的 @ 和空白才會照打的留著 */
function readItems(line: RuleLine, kind: "need" | "io") {
  mark(line, kind);
  const head = kind === "io" ? /^要交\s*[：:]?\s*/ : /^開始前要有\s*[：:]?\s*/;
  const list = line.text
    .trim()
    .replace(head, "")
    .replace(/[。.]$/, "");
  const items = line.parsed[kind];
  for (const item of splitItems(list).map(itemFrom)) {
    const isListed = items.some(
      ({ key, label }) => key === item.key && label === item.label,
    );
    if (!isListed) items.push({ ...item, lineId: line.lineId });
  }
}

/** 「要交代清楚」不算：後面要空一格，或第一樣是認得的東西 */
const isHandIn = ({ numbered }: RuleLine, [, list]: string[]) => {
  const [first] = splitItems(list);
  return (
    /^要交[ ：:]/.test(numbered) || (first !== undefined && isKnownItem(first))
  );
};

// ---------- 指到別的步驟 ----------
function readGate(line: RuleLine, [, stepName, result]: string[]) {
  const { parsed, context, lineId } = line;
  mark(line, "gate");
  const name = stepName.trim();
  const step = context.steps?.find((other) => other.name === name);
  if (!step || step.id === context.stepId) {
    const message = step ? "要先符合要指到別的步驟" : `沒有「${name}」這一步`;
    problem(line, "unknownStep", message);
    return;
  }
  const fact = result === "審查通過" ? "review" : "auto";
  if (
    parsed.gates.some((gate) => gate.step === step.id && gate.fact === fact)
  ) {
    problem(line, "duplicate", "同一個條件寫了兩次");
    return;
  }
  parsed.gates.push({ lineId, step: step.id, fact });
}

/** 只寫「退回 …」時，要對得到步驟才算 */
const isBack = (line: RuleLine, [, stepName]: string[]) =>
  /^(?:不同意|不符合)就退回/.test(line.numbered) ||
  (line.numbered.startsWith("退回") &&
    !!line.context.steps?.some((step) => step.name === stepName.trim()));

/** 退到哪一步，同名的算最前面那個。寫到後面也認，執行時會改成這一步重做 */
function backStep(line: RuleLine, name: string): string | null {
  const { steps = [], stepId } = line.context;
  const position = steps.findIndex((step) => step.id === stepId);
  const isPrevious = /^(?:前一步|上一步)$/.test(name);
  if (isPrevious && position !== 0) return "prev";
  if (name && !isPrevious) {
    const step = steps.find((other) => other.name === name);
    if (step) return step.id;
  }

  let message = `沒有「${name}」這一步`;
  if (!name) message = "要退回到哪一步？";
  else if (isPrevious) message = "這是第一步，沒有前一步可以退";
  const before = position > 0 ? steps[position - 1].name : null;
  const toBefore: TextFix[] =
    before === null
      ? []
      : [{ label: `退回 ${before}`, text: `不同意就退回 ${before}` }];
  problem(line, "unknownStep", message, [...toBefore, AS_CHECK]);
  return null;
}

function readBack(
  line: RuleLine,
  [, stepName, maxText, escalateText]: (string | undefined)[],
) {
  const { parsed, context, lineId } = line;
  mark(line, "back");
  if (hasBadMention(line, escalateText)) return;
  if (parsed.back) {
    problem(line, "duplicate", "「退回」寫了兩次，一步只能有一行");
    return;
  }
  const to = backStep(line, (stepName ?? "").replace(/^「|」$/g, "").trim());
  if (to === null) return;
  const max = maxText === undefined ? null : Number(maxText);
  if (max !== null && !isCount(max, 20)) {
    problem(line, "badCount", "最多退回幾次要是 1～20");
    return;
  }
  const escalate = whoIn(line, escalateText).at(0);
  if (escalate && !hasHuman(escalate, context)) {
    const reason = whyNotHuman([escalate], context);
    problem(line, "approveAi", `超過要找人決定，${reason}`);
    return;
  }
  parsed.back = { lineId, to, max, ...(escalate ? { escalate } : {}) };
}

// ---------- 沒動就提醒 ----------
const hoursOf = (count: string, unit: string) =>
  count === "半" ? 12 : Number(count) * (unit === "天" ? 24 : 1);

function readTimeout(
  line: RuleLine,
  [, count, unit, notifyText, thenCount, thenUnit, thenText]: string[],
) {
  const { parsed, lineId } = line;
  mark(line, "timeout");
  if (hasBadMention(line, notifyText) || hasBadMention(line, thenText)) return;
  if (parsed.timeout) {
    problem(line, "duplicate", "「沒動就提醒」寫了兩次，一步只能有一行");
    return;
  }
  const hours = hoursOf(count, unit);
  const then = thenCount
    ? { hours: hoursOf(thenCount, thenUnit), who: whoIn(line, thenText)[0] }
    : null;
  const isAllowed = (value: number) => isCount(value, TEXT_LIMITS.hours);
  if (!isAllowed(hours) || (then && !isAllowed(then.hours))) {
    problem(line, "badCount", "時間要是 1 小時～30 天");
    return;
  }
  const [notify] = whoIn(line, notifyText);
  parsed.timeout = { lineId, hours, notify, ...(then ? { then } : {}) };
}

interface Rule {
  pattern: RegExp;
  /** 寫法對了還要看別的 */
  accepts?: (line: RuleLine, match: string[]) => boolean;
  read: (line: RuleLine, match: string[]) => void;
}
/** 先中先算 */
const RULES: Rule[] = [
  { pattern: PATTERNS.who, read: readWho },
  { pattern: PATTERNS.when, read: readWhen },
  { pattern: PATTERNS.need, read: (line) => readItems(line, "need") },
  {
    pattern: PATTERNS.handIn,
    accepts: isHandIn,
    read: (line) => readItems(line, "io"),
  },
  { pattern: PATTERNS.approve, read: readApprove },
  { pattern: PATTERNS.gate, read: readGate },
  { pattern: PATTERNS.back, accepts: isBack, read: readBack },
  { pattern: PATTERNS.timeout, read: readTimeout },
  { pattern: PATTERNS.ask, read: readAsk },
  { pattern: PATTERNS.intake, read: readIntake },
];

/** 是規則就讀進 parsed（寫錯的記成問題），回 true；不是規則回 false */
export function readRule(line: RuleLine): boolean {
  for (const { pattern, accepts, read } of RULES) {
    const match = pattern.exec(line.numbered);
    if (!match || (accepts && !accepts(line, match))) continue;
    read(line, match);
    return true;
  }
  return false;
}
