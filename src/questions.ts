// 從 [需確認] 訊息裡讀出題目和選項，畫面拿來變成按鈕；沒變成按鈕的提醒作者。前端（web/）也用這一份
//
// 看過「選項：」或「問題N：」之後，緊接 2～6 行 A.～F. 或 ①～⑥ 就是選項：
// - 「問題N：」下面直接列 A.～F.（漏寫「選項：」）也算
// - 「選項：」寫在「問題N：」前面也算
// - 只有「問題N：」、但這題後面另有「選項：」時，以「選項：」底下那組為準
// 選項加了符號、粗體，或整排寫在同一行的，先由 normalizeOptions 整理

export interface Question {
  no: number;
  title: string;
  opts: Option[];
  /** 有寫「問題N：」 */
  named: boolean;
}
interface Option {
  key: string;
  label: string;
}

const LETTER_OPTION =
  /^\s*(?:[（(]([A-F])[）)]|([A-F])\s*[.、:：）)])\s*(\S.*)$/;
const CIRCLE_OPTION = /^\s*([①②③④⑤⑥])\s*(\S.*)$/;
const OPTIONS_HEAD = /^\s*選項\s*[:：]\s*$/;
const QUESTION_HEAD = /^\s*問題\s*(\d+)\s*[:：]\s*(.*)$/;
/** 「選項：」加了符號、粗體，或選項接在同一行 */
const LOOSE_HEAD =
  /^\s*(?:(?:[-*•・]|#{1,6})\s+)?(?:\*\*)?選項(?:\*\*)?\s*[:：](?:\*\*)?\s*(.*)$/;
/** 寫在句子後面：「要上線嗎？選項：A. 上 B. 不上」 */
const HEAD_AFTER_SENTENCE =
  /^(.*[。；;，,！!？?、）)\]】\s])選項\s*[:：]\s*(.*)$/;
/** 也認「A（建議）：」 */
const LOOSE_LETTER_OPTION =
  /^(?:[（(]([A-F])[）)]|([A-F])(?:\s*[（(]([^（）()\n]{1,12})[）)])?\s*[.、:：）)])\s*(\S.*)$/;
const INLINE_OPTION =
  /(^|[\s／/；;，,、。|｜])(?:[（(]([A-F])[）)]|([A-F])(?:\s*[（(]([^（）()\n]{1,12})[）)])?\s*[.、:：）)])\s*/g;
const LETTERS = "ABCDEF";

// ---------- 整理成標準寫法 ----------
const isStrictOption = (line: string) =>
  LETTER_OPTION.test(line) || CIRCLE_OPTION.test(line);

const withoutMarks = (line: string) =>
  line
    .replace(/\*\*/g, "")
    .replace(/^\s*(?:[-*•・]\s*|\d+[.)]\s+)/, "")
    .trim();

const optionLine = (key: string, label: string, note?: string) =>
  `${key}. ${label}${note ? `（${note.trim()}）` : ""}`;

/** 認得就回標準寫法，不認得回 null */
function looseOption(line: string): string | null {
  const text = withoutMarks(line);
  const match = LOOSE_LETTER_OPTION.exec(text);
  if (match) {
    const [, bracketed, plain, note, label] = match;
    return optionLine(bracketed || plain, label.trim(), note);
  }
  return CIRCLE_OPTION.test(text) ? text : null;
}

const isOption = (line: string) =>
  isStrictOption(line) || looseOption(line) !== null;

/** 「A. 通過 B. 退回」拆成一行一個。要從 A 開始照順序，至少兩個 */
function inlineOptions(line: string): string[] | null {
  const text = withoutMarks(line);
  const found: { key: string; note?: string; from: number; to: number }[] = [];
  for (const match of text.matchAll(INLINE_OPTION)) {
    const [whole, , bracketed, plain, note] = match;
    const key = bracketed || plain;
    if (key !== LETTERS[found.length]) continue;
    if (!found.length && match.index) continue;
    const from = match.index;
    found.push({ key, note, from, to: from + whole.length });
  }
  if (found.length < 2) return null;
  const labels = found.map(({ to }, index) =>
    text
      .slice(to, found[index + 1]?.from)
      .replace(/[\s／/；;，,、|｜]+$/, "")
      .replace(/\s+或$/, ""),
  );
  if (!labels.every(Boolean)) return null;
  return found.map(({ key, note }, index) =>
    optionLine(key, labels[index], note),
  );
}

/** before：「選項：」前面的句子；rest：同一行接著寫的選項 */
interface Head {
  before?: string;
  rest?: string;
}
/** 這一行是不是「選項：」 */
function readHead(lines: string[], index: number): Head | null {
  const line = lines[index];
  const head = LOOSE_HEAD.exec(line);
  if (head) {
    const rest = head[1].replace(/\*\*$/, "").trim();
    if (!rest) return {};
    return isOption(rest) ? { rest } : null;
  }
  const match = isStrictOption(line) ? null : HEAD_AFTER_SENTENCE.exec(line);
  if (!match) return null;
  const before = match[1].replace(/[\s，,；;、]+$/, "");
  const rest = match[2].trim();
  if (rest) return isOption(rest) ? { before, rest } : null;
  const next = lines.slice(index + 1).find((later) => later.trim());
  return next && isOption(next) ? { before } : null;
}

function tidyRun(run: string[]): string[] {
  if (run.length === 1) return inlineOptions(run[0]) ?? run;
  if (run.length > 6) return run;
  return run.map((line) =>
    isStrictOption(line) ? line : (looseOption(line) ?? line),
  );
}

/** 只整理「選項：」後面緊接的那一組（中間只能隔空行或「問題N：」），其他列點不動 */
export function normalizeOptions(text: string): string {
  const lines = text.split("\n");
  let afterHead = false;
  for (let index = 0; index < lines.length; index++) {
    const head = readHead(lines, index);
    if (head) {
      if (!OPTIONS_HEAD.test(lines[index])) {
        const tidy = [head.before, "選項：", head.rest];
        lines.splice(index, 1, ...tidy.filter((line) => !!line).map(String));
      }
      if (head.before) index++;
      afterHead = true;
      continue;
    }
    if (!afterHead || !lines[index].trim() || QUESTION_HEAD.test(lines[index]))
      continue;
    afterHead = false;
    const following = lines.slice(index);
    const end = following.findIndex((line) => !isOption(line));
    const run = end < 0 ? following : following.slice(0, end);
    const tidy = tidyRun(run);
    lines.splice(index, run.length, ...tidy);
    index += Math.max(tidy.length, 1) - 1;
  }
  return lines.join("\n");
}

// ---------- 讀題目 ----------
function readOption(line: string): Option | null {
  const letter = LETTER_OPTION.exec(line);
  if (letter) return { key: letter[1] || letter[2], label: letter[3].trim() };
  const circle = CIRCLE_OPTION.exec(line);
  return circle ? { key: circle[1], label: circle[2].trim() } : null;
}

/** 從這一行開始連續的選項。最多讀 7 個，好知道是不是超過 6 個 */
function readOptions(lines: string[], start: number): Option[] {
  const options: Option[] = [];
  for (const line of lines.slice(start, start + 7)) {
    const option = readOption(line);
    if (!option) break;
    options.push(option);
  }
  return options;
}

/** 這一題後面（下一個「問題N：」之前）還有沒有「選項：」 */
function hasLaterHead(lines: string[], start: number): boolean {
  for (const line of lines.slice(start)) {
    if (QUESTION_HEAD.test(line)) return false;
    if (OPTIONS_HEAD.test(line)) return true;
  }
  return false;
}

const canBeButtons = (options: Option[]) =>
  options.length >= 2 &&
  options.length <= 6 &&
  new Set(options.map((option) => option.key)).size === options.length;

export function parseQuestions(text: string): Question[] {
  const lines = normalizeOptions(text).split("\n");
  const questions: Question[] = [];
  let heading: { no: number; title: string } | null = null;
  /** 上一組選項之後看過的提示 */
  let cue: "options" | "question" | null = null;
  for (let index = 0; index < lines.length; index++) {
    const question = QUESTION_HEAD.exec(lines[index]);
    if (question) {
      heading = { no: Number(question[1]), title: question[2].trim() };
      cue ??= "question";
      continue;
    }
    if (OPTIONS_HEAD.test(lines[index])) {
      cue = "options";
      continue;
    }
    if (!cue) continue;
    const opts = readOptions(lines, index);
    if (!opts.length) continue;
    const end = index + opts.length;
    index = end - 1;
    if (cue === "question" && hasLaterHead(lines, end)) continue;
    if (!canBeButtons(opts)) continue;
    questions.push({
      no: heading ? heading.no : questions.length + 1,
      title: heading ? heading.title : "",
      opts,
      named: !!heading,
    });
    heading = null;
    cue = null;
  }
  return questions;
}

// ---------- 提醒 ----------
/** 發文時看到這句就擋下（post-format.js），其他的只提醒 */
export const NO_BUTTONS = "沒有變成按鈕";
const NEEDS_CONFIRM = /^\s*(?:\[[^\]\n]{0,12}\]\s*)*\[需確認\]/;
const HOW_TO =
  "「選項：」單獨一行，下一行起一個選項一行，緊接 2～6 行 A.～F.（中間不空行、不加粗、不加項目符號）";

const hasHead = (lines: string[]) =>
  lines.some((line) => LOOSE_HEAD.test(line) || HEAD_AFTER_SENTENCE.test(line));
const questionNumber = (line: string) => QUESTION_HEAD.exec(line)?.[1];

/** 這一題寫了「選項：」 */
function questionHasHead(lines: string[], number: string): boolean {
  const start = lines.findIndex((line) => questionNumber(line) === number);
  const after = lines.slice(start + 1);
  const end = after.findIndex((line) => QUESTION_HEAD.test(line));
  return hasHead(end < 0 ? after : after.slice(0, end));
}

/** [需確認] 有選項卻沒變成按鈕，或有題目沒讀到選項 */
export function optionWarnings(text: string): string[] {
  if (!NEEDS_CONFIRM.test(text)) return [];
  const lines = normalizeOptions(text).split("\n");
  const hasList = lines.filter((line) => LETTER_OPTION.test(line)).length >= 2;
  const questions = parseQuestions(text);
  if (!questions.length && (hasList || hasHead(lines)))
    return [
      `這則 [需確認] 有「選項：」或 A./B. 條列，但${NO_BUTTONS}：${HOW_TO}。`,
    ];

  const read = new Set(
    questions.filter(({ named }) => named).map(({ no }) => String(no)),
  );
  const numbers = new Set(
    lines.map(questionNumber).filter((number) => number !== undefined),
  );
  const missing = [...numbers].filter((number) => !read.has(number));
  // 寫了「選項：」卻讀不到，一定是寫錯，不是要人自由回答
  const broken = missing.filter((number) => questionHasHead(lines, number));
  if (broken.length)
    return [
      `這則 [需確認] 的問題${broken.join("、")}有「選項：」，但${NO_BUTTONS}：${HOW_TO}。`,
    ];
  if (missing.length && hasList)
    return [
      `這則 [需確認] 的問題${missing.join("、")}沒有解析到選項，不會出按鈕。這題本來就要人自由回答的話不用改；要出按鈕，下次在該題下一行寫「選項：」，再緊接 2～6 行 A.～F.（規格 3.9.1）。`,
    ];
  return [];
}
