// 先問問題、收件整理：檢查流程設定裡的做法，和送來的題目、重點、回答
import { ApiError, invalid } from "../../api.ts";
import type { Answer, Point, Question, TodoState } from "../flow-card-types.ts";
import type { OPENERS } from "./flow-questions-state.ts";
import { readText as clip } from "../cards/flow-step-open.ts";
import {
  CONDITION_ID,
  isInput,
  isList,
  isMissing,
  isOneOf,
  isText,
  isUnique,
  isWithin,
  whoKey,
  type Input,
  type StepRules,
} from "../settings/flow-step-input.ts";
import type { Check, StepTodo, Who } from "../flow-types.ts";

const MAX_ACTIONS = 2;
const MAX_PEOPLE = 20;
const MAX_ROUNDS = 3;
const MAX_QUESTIONS = 10;
const MAX_OPTIONS = 6;
const MAX_POINTS = 20;
const MAX_TEXT = 300;
const MAX_WHY = 200;
const MAX_OPTION = 100;
const MAX_ANSWER = 1000;
const MAX_DRAFT = 4000;
/** 先收件，再問問題 */
const TYPES = ["intake", "ask"] as const;

// ---------- 流程設定 ----------
type Rules = Pick<StepRules, "check" | "humans" | "roles" | "scope"> & {
  /** 這一步已經用掉的代號 */
  ids: Set<string>;
};
function readPeople(value: unknown, what: string, rules: Rules): Who[] {
  const { humans, roles } = rules;
  const check: Check = rules.check;
  check(
    isList(value, 1, MAX_PEOPLE),
    `Pick 1 to ${MAX_PEOPLE} people for ${what}`,
  );
  const people = value.map((item): Who => {
    const { kind, id } = isInput(item) ? item : {};
    check(
      isOneOf(kind, ["person", "role", "lead", "requester"]),
      "Pick a person, a role, the project lead or the requester",
    );
    if (kind === "lead" || kind === "requester") return { kind };
    check(
      typeof id === "string" &&
        (kind === "person" ? humans.has(id) : roles.has(id)),
      "Only people can answer (pick a person or a role)",
    );
    return { kind, id };
  });
  check(isUnique(people.map(whoKey)), "Duplicate person");
  return people;
}
function readAction(value: unknown, rules: Rules): StepTodo {
  const { ids } = rules;
  const check: Check = rules.check;
  check(isInput(value), "Expected a workflow object");
  const { id, type } = value;
  check(isOneOf(type, TYPES), "Unknown action type (intake, ask)");
  check(
    isText(id, CONDITION_ID) && id !== "sys" && !ids.has(id),
    "Action id must be unique in the step (letters, digits, _ or -)",
  );
  ids.add(id);
  if (type === "intake")
    return { id, type, confirm: readPeople(value.confirm, "confirm", rules) };
  // 沒寫就沒有：不寫輪數是不限，不寫沒人答怎麼辦是一直等、不提醒
  const mode = value.mode ?? "any";
  const maxRounds = value.maxRounds ?? null;
  const restate = value.restate ?? true;
  const noAnswer = value.noAnswer ?? "wait";
  check(isOneOf(mode, ["any", "all"]), "Ask mode must be any or all");
  check(
    maxRounds === null || isWithin(maxRounds, 1, MAX_ROUNDS),
    `maxRounds must be 1 to ${MAX_ROUNDS} (or left out)`,
  );
  check(typeof restate === "boolean", "restate must be true or false");
  check(
    isOneOf(noAnswer, ["wait", "escalate", "assume"]),
    "noAnswer must be wait, escalate or assume",
  );
  const { length } = (value.confirm ?? []) as { length?: unknown };
  return {
    id,
    type,
    who: readPeople(value.who, "who", rules),
    mode,
    maxRounds,
    restate,
    ...(restate && length
      ? { confirm: readPeople(value.confirm, "confirm", rules) }
      : {}),
    noAnswer,
  };
}
export function validateActions(value: unknown, rules: Rules): StepTodo[] {
  const check: Check = rules.check;
  if (isMissing(value)) return [];
  check(isList(value, 0, MAX_ACTIONS), `Up to ${MAX_ACTIONS} actions per step`);
  if (!value.length) return [];
  check(rules.scope === "card", "Only per-card steps can have actions");
  const actions = value
    .map((item) => readAction(item, rules))
    .sort((one, other) => TYPES.indexOf(one.type) - TYPES.indexOf(other.type));
  check(
    isUnique(actions.map(({ type }) => type)),
    "Only one action of each type per step",
  );
  return actions;
}

// ---------- 送來的內容 ----------
/** 太長是 null，不是文字是空的 */
function readText(value: unknown, max: number) {
  const text = typeof value === "string" ? value.trim() : "";
  return text.length <= max ? text : null;
}
const fieldsOf = (value: unknown): Input => (value ?? {}) as Input;

export function cleanQuestions(value: unknown): Question[] {
  if (!isList(value, 1, MAX_QUESTIONS))
    throw invalid("questions 要是 1～10 題");
  return value.map((item, i) => {
    const question = fieldsOf(item);
    const text = readText(question.text, MAX_TEXT);
    const why = readText(question.why ?? "", MAX_WHY);
    const options = question.options ?? [];
    const suggest = question.suggest ?? null;
    if (!text) throw invalid("每題 text 要是 1～300 字");
    if (why === null) throw invalid("why 最多 200 字");
    if (!isList(options, 0, MAX_OPTIONS)) throw invalid("options 最多 6 個");
    const labels = options.map((option) => {
      const label = readText(option, MAX_OPTION);
      if (!label) throw invalid("每個選項要是 1～100 字");
      return label;
    });
    if (suggest !== null && !isWithin(suggest, 0, labels.length - 1))
      throw invalid("suggest 要是選項的序號（從 0 起）");
    const { optional } = question;
    if (optional !== undefined && typeof optional !== "boolean")
      throw invalid("optional 需為 true／false");
    return {
      id: `a${i + 1}`,
      text,
      ...(why ? { why } : {}),
      options: labels,
      ...(suggest !== null ? { suggest } : {}),
      ...(optional ? { optional } : {}),
    };
  });
}
export function cleanPoints(value: unknown): Point[] {
  if (!isList(value, 1, MAX_POINTS)) throw invalid("points 要是 1～20 點");
  return value.map((item) => {
    const { text: written, assumed } = fieldsOf(item);
    const text = readText(written, MAX_TEXT);
    if (!text) throw invalid("每點 text 要是 1～300 字");
    if (assumed !== undefined && typeof assumed !== "boolean")
      throw invalid("assumed 需為 true／false");
    return { text, ...(assumed ? { assumed } : {}) };
  });
}
/** isDraft：先存著，不檢查必答 */
export function cleanAnswers(
  value: unknown,
  questions: Question[],
  isDraft = false,
): Answer[] {
  if (!isList(value, 0, questions.length))
    throw invalid("answers 要是每題一筆 { id, choice, text }");
  const answers = new Map<string, Answer>();
  const seen = new Set<string>();
  for (const item of value) {
    const given = fieldsOf(item);
    const question = questions.find(({ id }) => id === given.id);
    if (!question || seen.has(question.id))
      throw invalid("answers 的 id 要是這一輪的題目，一題一筆");
    const { id, options } = question;
    seen.add(id);
    const choice = given.choice ?? null;
    const text = readText(given.text ?? "", MAX_ANSWER);
    if (choice !== null && !isWithin(choice, 0, options.length - 1))
      throw invalid("choice 要是選項的序號（從 0 起）");
    if (text === null) throw invalid("打字的回答最多 1000 字");
    if (choice !== null || text)
      answers.set(id, {
        id,
        ...(choice !== null ? { choice } : {}),
        ...(text ? { text } : {}),
      });
  }
  const missing = isDraft
    ? []
    : questions.filter(({ id, optional }) => !optional && !answers.has(id));
  if (missing.length)
    throw invalid(`還有必答題沒答：${missing.map(({ id }) => id).join("、")}`);
  return [...answers.values()];
}

// ---------- 送出題目、重點、草稿 ----------
/** 還不能出題、整理的原因 */
export function assertMayOpen({ state, canWrite }: TodoState) {
  const refuse = (code: string, message: string) =>
    new ApiError(409, code, message);
  if (state === "waiting" || state === "confirming")
    throw refuse(
      "WAITING_ANSWER",
      state === "waiting" ? "上一輪還在等人回答" : "還在等人確認",
    );
  if (canWrite) return;
  if (state === "done")
    throw refuse("ACTION_DONE", "這一項已經做完；鎖版後要改，請人開新版");
  if (state === "escalated") throw refuse("ESCALATED", "等專案負責人決定");
  throw new ApiError(
    403,
    "FORBIDDEN",
    "還沒輪到這一項，或你不是卡片負責人、這一步的負責人、專案負責人",
  );
}
/** 送來的內容：存的值、紀錄的字、通知的摘要 */
export function readOpener(
  op: (typeof OPENERS)[number],
  body: Record<string, unknown>,
  round: number,
  maxRounds: number | null,
) {
  if (op === "ask") {
    const questions = cleanQuestions(body.questions);
    const count = questions.length;
    return {
      value: { questions },
      what: `出了 ${count} 題（第 ${round} 輪）`,
      lead: `有 ${count} 個問題想請你回答（第 ${round} 輪${maxRounds ? `，最多 ${maxRounds} 輪` : ""}）`,
      summary: questions[0].text,
    };
  }
  if (op === "restate") {
    const points = cleanPoints(body.points);
    return {
      value: { points },
      what: `整理成 ${points.length} 點請人確認`,
      lead: "需求整理成幾點了，請你確認",
      summary: points[0].text,
    };
  }
  const text = clip(body.text, MAX_DRAFT + 1);
  if (!text || text.length > MAX_DRAFT) throw invalid("text 要是 1～4000 字");
  return {
    value: { text },
    what: "送出收件草稿請人看",
    lead: "收件整理好了，請你看對不對",
    summary: text,
  };
}
