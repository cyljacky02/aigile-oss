// 卡片欄位：可以填什麼、上限多少、怎麼讀進來。不碰資料庫
import { ApiError, invalid, type People, type Person } from "../api.ts";
import { BUILTIN_RESULTS } from "./card-decisions.ts";
import { DECISION, NOTE } from "./card-view.ts";

export const CARD_STATUSES = [
  "待整理",
  "待處理",
  "進行中",
  "待確認",
  "受阻",
  "已完成",
  "已封存",
];
/**
 * 人類紀錄：人記內容用。AI 平常的列表、張數、團隊狀態都不含，也不發群組訊息；
 * AI 主動查得到但只能讀，唯一能做的是整理完標已完成並註明 mergedInto
 */
export const CARD_TYPES = ["工作", "阻塞", DECISION, NOTE];
/** 文字欄位：錯誤訊息裡的名稱、最多幾個字 */
const FIELDS = {
  title: ["標題", 100],
  reason: ["原因", 500],
  next: ["下一步", 300],
  blocker: ["阻塞", 300],
  criteria: ["完成條件", 500],
  question: ["決策問題", 200],
  recommendation: ["建議方案", 500],
  impact: ["影響", 200],
  afterNext: ["決定後", 300],
  handover: ["交接說明", 300],
  takeover: ["接手原因", 200],
  progress: ["做到哪", 300],
  changes: ["改了什麼", 300],
  nextStep: ["下一步", 300],
  caution: ["注意", 300],
} as const;
export type TextField = keyof typeof FIELDS;
const MAX_OPTIONS = 4;
const MAX_OPTION = 40;
const MAX_STATUS_REASON = 500;

export type Body = Record<string, unknown>;

export const labelOf = (field: TextField) => FIELDS[field][0];
export const maxOf = (field: TextField) => FIELDS[field][1];
/** 讀一個文字欄位並檢查長度；沒帶是 undefined */
export function readText(
  body: Body,
  field: TextField,
  { required = false } = {},
) {
  if (body[field] === undefined) return undefined;
  const [label, max] = FIELDS[field];
  const value = String(body[field] ?? "").trim();
  if (required && !value) throw invalid(`${label}不可空白`);
  if (value.length > max) throw invalid(`${label}上限 ${max} 字`);
  return value;
}
export function readStatus(value: unknown) {
  const status = CARD_STATUSES.find((item) => item === value);
  if (!status) throw invalid(`status 需為：${CARD_STATUSES.join("、")}`);
  return status;
}
export function readType(value: unknown) {
  const type = CARD_TYPES.find((item) => item === value);
  if (!type) throw invalid(`type 需為：${CARD_TYPES.join("、")}`);
  return type;
}
export function readStatusReason({ statusReason: reason }: Body) {
  if (reason === undefined) return "";
  if (typeof reason !== "string" || reason.trim().length > MAX_STATUS_REASON)
    throw invalid("改狀態的原因上限 500 字");
  return reason.trim();
}
/** 決策卡的選項：陣列，或一行一個 */
export function readOptions(raw: unknown) {
  const list: unknown[] = Array.isArray(raw)
    ? raw
    : String(raw ?? "").split("\n");
  const options = [
    ...new Set(list.map((item) => String(item ?? "").trim()).filter(Boolean)),
  ];
  if (options.length > MAX_OPTIONS) throw invalid("選項最多 4 個");
  for (const option of options) {
    if (option.length > MAX_OPTION)
      throw invalid(`每個選項上限 ${MAX_OPTION} 字`);
    if (BUILTIN_RESULTS.includes(option))
      throw invalid(`選項不能叫「${option}」，這兩個決定方式本來就有`);
  }
  return options;
}

// ---------- 成員 ----------
/** 有效的成員 id；沒填是 null */
export function readPerson(people: People, id: unknown, label: string) {
  if (id === null || id === "" || id === undefined) return null;
  const person = people.get(String(id));
  if (!person || person.kind === "system" || person.status !== "active")
    throw invalid(`${label}不是有效的成員`);
  return person.id;
}
export function readDecider(people: People, id: unknown) {
  const person = people.get(String(id || ""));
  if (person?.kind !== "human" || person.status !== "active")
    throw invalid("決策者必須是人類成員");
  return person.id;
}
/** 人類紀錄的負責人、等誰只能是人類。changing：正要把卡片改成人類紀錄 */
export function assertHumans(
  people: People,
  ids: (string | null)[],
  changing = false,
) {
  for (const id of ids) {
    const person = id ? people.get(id) : null;
    if (!id || person?.kind === "human") continue;
    throw new ApiError(
      400,
      "HUMAN_NOTE_HUMANS",
      changing
        ? `負責人或等誰是 AI（${person?.name}）：請先改成人類，才能改成人類紀錄。`
        : `人類紀錄的負責人、等誰只能是人類（${person?.name || id} 是 AI）。`,
    );
  }
}
/** 負責人、等誰只能選同專案的成員 */
export const sameProjectRule =
  (projectsOf: (person: Person) => string[]) =>
  (
    people: People,
    id: string | null,
    project: string | null,
    label: string,
  ) => {
    const person = id ? people.get(id) : null;
    if (!id || !project || (person && projectsOf(person).includes(project)))
      return;
    throw new ApiError(
      400,
      "PROJECT_MISMATCH",
      `${label}「${person?.name || id}」不屬於這張卡的專案（${project}），只能指派同專案成員。`,
    );
  };
