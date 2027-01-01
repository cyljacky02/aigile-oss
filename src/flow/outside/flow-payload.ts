// 流程送出去的內容：可以放哪些欄位、三種格式（欄位、一行文字、JSON 範本）怎麼檢查和填。不碰資料庫
import { invalid } from "../../api.ts";

/** 專案的事，連線可以訂閱 */
export const PROJECT_EVENTS = {
  "card.created": "卡片建立",
  "card.status": "卡片改狀態",
  "card.owner": "卡片換負責人",
  "card.closed": "卡片結案",
  "message.ask": "[需確認]",
  "message.blocked": "[受阻]",
  "review.request": "送審",
  "review.pass": "審查通過",
  "review.changes": "審查退回",
};
export const EVENT_NAMES: Record<string, string | undefined> = {
  start: "開始",
  done: "做完",
  back: "被退回",
  stuck: "卡住",
  run: "執行",
  notifyFail: "有通知送不出去",
  ...PROJECT_EVENTS,
};
export const FLOW_FIELDS = [
  "card",
  "step",
  "event",
  "status",
  "link",
  "at",
  "title",
  "owner",
  "doer",
  "message",
] as const;
type Field = (typeof FLOW_FIELDS)[number];
const isField = (name: unknown): name is Field =>
  FLOW_FIELDS.some((field) => field === name);

const MAX_LINE = 500;
const MAX_JSON_BYTES = 8192;

export type PayloadBody =
  { mode: "fields"; fields: Field[] } | { mode: "text" | "json"; text: string };
/** 可以填進去的值 */
export interface PayloadValues extends Partial<Record<Field, string | null>> {
  id: string;
  type: string;
  event: string;
  /** 舊格式才看：專案同意送標題 */
  sendTitle?: boolean;
  /** 一行文字裡，事件另外怎麼寫 */
  eventLabel?: string;
}
type Values = Partial<Record<string, unknown>>;

/** 去掉頭尾空白、最多幾個字；不是文字的當成沒填 */
export const readText = (value: unknown, max: number) =>
  (typeof value === "string" ? value.trim() : "").slice(0, max);
const bytesOf = (text: string) => new TextEncoder().encode(text).length;

// ---------- 檢查 ----------
/** 差幾個字母 */
function distance(from: string, to: string) {
  let row = Array.from({ length: to.length + 1 }, (_, i) => i);
  for (let i = 0; i < from.length; i++) {
    const next = [i + 1];
    for (let j = 0; j < to.length; j++)
      next.push(
        Math.min(
          row[j + 1] + 1,
          next[j] + 1,
          row[j] + (from[i] === to[j] ? 0 : 1),
        ),
      );
    row = next;
  }
  return row[to.length];
}
/** 有不認得的欄位就說是哪個，順便猜他想打什麼；沒問題是 null */
export function checkTemplate(template: string) {
  for (const [, name] of template.matchAll(/\{\{\s*([^}\s]*)\s*\}\}/g)) {
    if (isField(name)) continue;
    const [nearest] = FLOW_FIELDS.map((field) => ({
      field,
      far: distance(field, name),
    })).sort((a, b) => a.far - b.far);
    const guess = nearest.far <= 2 ? `，是不是 {{${nearest.field}}}？` : "";
    return `沒有 {{${name}}} 這個欄位${guess}`;
  }
  return null;
}
/** 要送什麼。null 是改回舊格式 */
export function readBody(value: unknown, kind?: string): PayloadBody | null {
  if (value === null) return null;
  const { mode, fields, text } = (value ?? {}) as Record<string, unknown>;
  if (mode === "fields") {
    if (!Array.isArray(fields) || !fields.every(isField))
      throw invalid("欄位只能是 " + FLOW_FIELDS.join("、"));
    return { mode, fields: FLOW_FIELDS.filter((f) => fields.includes(f)) };
  }
  const template = typeof text === "string" ? text.trim() : "";
  if (mode === "text") {
    assertReadable(mode, kind);
    if (!template || template.length > MAX_LINE)
      throw invalid("一行文字 1～500 字");
  } else if (mode === "json") {
    if (!template || bytesOf(template) > MAX_JSON_BYTES)
      throw invalid("JSON 範本上限 8 KB");
  } else throw invalid("body.mode 只能是 fields、text 或 json");
  const problem = checkTemplate(template);
  if (problem) throw invalid(problem);
  if (mode === "json")
    try {
      fillJson(template, {});
    } catch {
      throw invalid("不是合法的 JSON 物件，請檢查括號、引號與逗號");
    }
  return { mode, text: template };
}
export function assertReadable(mode?: string, kind?: string) {
  if (mode === "text" && kind === "act")
    throw invalid("請它做事的連線要送欄位（對方要讀得懂），不能只送一行文字");
}

// ---------- 填值 ----------
const fill = (template: string, values: Values) =>
  template.replace(/\{\{\s*([a-z]+)\s*\}\}/g, (_, name: string) =>
    String(values[name] ?? ""),
  );
/** 引號裡的接成文字；沒有引號的換成完整的 JSON 值 */
export function fillJson(template: string, values: Values) {
  const filled = template.replace(
    /"(?:[^"\\]|\\[\s\S])*"|\{\{\s*([a-z]+)\s*\}\}/g,
    (part, name?: string) =>
      JSON.stringify(
        name ? (values[name] ?? "") : fill(JSON.parse(part), values),
      ),
  );
  const result: unknown = JSON.parse(filled);
  if (!result || typeof result !== "object" || Array.isArray(result))
    throw new Error("請填一個 JSON 物件");
  if (bytesOf(JSON.stringify(result)) > MAX_JSON_BYTES)
    throw new Error("送出的 JSON 超過 8 KB");
  return result as Record<string, unknown>;
}
const isDiscord = (host = "") =>
  /(^|\.)discord(app)?\.com$/i.test(host.split(":")[0]);

/** extra：只有欄位和 JSON 放得下，例如回報網址 */
export function buildPayload(
  { body, host }: { body?: PayloadBody; host?: string },
  values: PayloadValues,
  extra: Record<string, string> = {},
): Record<string, unknown> {
  const { id, type, event } = values;
  if (body?.mode === "text") {
    const name = values.eventLabel || EVENT_NAMES[event] || event;
    const text = fill(body.text, { ...values, event: name });
    return isDiscord(host) ? { content: text } : { text };
  }
  if (body?.mode === "json")
    return { ...fillJson(body.text, { ...values }), ...extra };
  if (body?.mode === "fields") {
    const chosen = body.fields.map((field) => [field, values[field] ?? ""]);
    return { id, type, ...Object.fromEntries(chosen), ...extra };
  }
  const { card, step, status, title, sendTitle } = values;
  const shown = sendTitle ? { title } : {};
  return { id, type, event, card, step, status, ...shown, ...extra };
}
/** 會不會用到這個欄位；用不到就不查 */
export function usesField({ body }: { body?: PayloadBody }, field: Field) {
  if (!body) return false;
  return body.mode === "fields"
    ? body.fields.includes(field)
    : body.text.replace(/\s+/g, "").includes(`{{${field}}}`);
}
export const isTooLong = (payload: unknown) =>
  bytesOf(JSON.stringify(payload)) > MAX_JSON_BYTES;
