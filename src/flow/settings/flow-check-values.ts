// 存流程時讀每一格的值：型別、長度、有沒有重複。不對就回 400，訊息是英文，AI 也看得懂
import { invalid } from "../../api.ts";
import type { Check } from "../flow-types.ts";

const MAX_NAME = 100;
type Fields = Record<string, unknown>;

export const check: Check = (condition, message) => {
  if (!condition) throw invalid(message);
};
/** 不確認是不是物件，沒有的欄位是 undefined */
export const fieldsOf = (value: unknown): Fields => Object(value);

export function readObject(value: unknown): Fields {
  check(
    value && typeof value === "object" && !Array.isArray(value),
    "Expected a workflow object",
  );
  return value as Fields;
}
export function readText(value: unknown, max: number, message: string) {
  const text = typeof value === "string" ? value.trim() : "";
  check(text && text.length <= max, message);
  return text;
}
export const readString = (value: unknown, max = MAX_NAME) =>
  readText(value, max, "Invalid workflow name or identifier");
export function readId(value: unknown) {
  check(
    typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value),
    "Invalid stable ID",
  );
  return value;
}
export function readList(value: unknown, max: number): unknown[] {
  check(Array.isArray(value) && value.length <= max, "Invalid workflow list");
  return value;
}
export function unique<Value>(values: Value[]) {
  check(new Set(values).size === values.length, "Duplicate workflow entry");
  return values;
}
/** 一串不重複的名稱或代號 */
export const readStrings = (value: unknown, max: number, maxLength?: number) =>
  unique(readList(value, max).map((item) => readString(item, maxLength)));
export function readOption<Option extends string>(
  value: unknown,
  options: readonly Option[],
) {
  const option = options.find((item) => item === value);
  check(option !== undefined, "Unknown workflow option");
  return option;
}
export function readBoolean(value: unknown) {
  check(typeof value === "boolean", "Expected a boolean");
  return value;
}
