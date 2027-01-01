// 打字版：存檔時檢查每一行原文，只留認得的欄位
import {
  CONDITION_ID,
  isInput,
  isList,
  isMissing,
  isOneOf,
  isText,
  type Input,
} from "./flow-step-input.ts";
import type {
  Check,
  JudgeMode,
  JudgeRule,
  LineRef,
  TextLine,
  Who,
} from "../flow-types.ts";

export const JUDGE_MODES: readonly JudgeMode[] = [
  "human",
  "ai",
  "aiThenHuman",
  "self",
];
const MAX_LINES = 40;
const MAX_LINE_TEXT = 200;

/** 空的清單當成沒寫；不是清單但有長度的，留給後面的檢查擋 */
const hasLength = (value: unknown) => {
  if (typeof value === "string") return value !== "";
  return (
    typeof value === "object" &&
    value !== null &&
    "length" in value &&
    !!value.length
  );
};

const readKind = ({ kind }: Input) =>
  isOneOf(kind, ["person", "role", "lead", "requester"]) ? kind : null;
/** 這裡不查名單：人可能已經離開，字還是要留 */
function readPeople(value: unknown, check: Check): Who[] {
  const message = "Pick people, roles or the project lead";
  check(isList(value, 0, 20), message);
  // 全部看過才逐一讀
  const people = value.map((item) => ({
    item,
    kind: isInput(item) ? readKind(item) : null,
  }));
  return people.map(({ item, kind }) => {
    check(isInput(item) && kind, message);
    if (kind === "lead" || kind === "requester") return { kind };
    return { kind, id: String(item.id ?? "").slice(0, 64) };
  });
}

function readLineJudge(value: unknown, check: Check): JudgeRule | null {
  if (isMissing(value)) return null;
  check(
    isInput(value) && isOneOf(value.mode, JUDGE_MODES),
    "Unknown judge mode (human, ai, aiThenHuman, self)",
  );
  const { mode, ai, human } = value;
  return {
    mode,
    ...(hasLength(ai) ? { ai: readPeople(ai, check) } : {}),
    ...(hasLength(human) ? { human: readPeople(human, check) } : {}),
  };
}

function readRefs(value: unknown, check: Check): LineRef[] | null {
  if (!hasLength(value)) return null;
  check(isList(value, 0, 20), "Up to 20 refs per line");
  return value.map((ref) => {
    check(
      isInput(ref) && typeof ref.label === "string" && ref.label.length <= 60,
      "Ref needs a label",
    );
    const [who] = readPeople([ref], check);
    return { label: ref.label, ...who };
  });
}

export function readLines(text: unknown, check: Check): TextLine[] {
  check(
    isInput(text) && isList(text.lines, 0, MAX_LINES),
    "Step text: up to 40 lines",
  );
  const ids = new Set<string>(["sys"]);
  return text.lines.map((line) => {
    check(
      isInput(line) && isText(line.id, CONDITION_ID) && !ids.has(line.id),
      "Line id must be unique in the step (letters, digits, _ or -)",
    );
    const { id, text: content, as } = line;
    ids.add(id);
    check(
      typeof content === "string" &&
        content.length <= MAX_LINE_TEXT &&
        !/[\r\n]/.test(content),
      "Each line is up to 200 characters, one line",
    );
    check(isMissing(as) || as === "check", 'Line "as" must be check');
    const judge = readLineJudge(line.judge, check);
    const refs = readRefs(line.refs, check);
    return {
      id,
      text: content,
      ...(refs ? { refs } : {}),
      ...(as ? { as } : {}),
      ...(judge ? { judge } : {}),
    };
  });
}
