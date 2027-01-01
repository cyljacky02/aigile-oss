// 模型設定表單上的每一欄：檢查格式，回傳整理過的
import { ApiError, invalid } from "../api.ts";
import { checkModelUrl } from "./model-addresses.ts";
import { defaultUrlOf } from "./model-providers.ts";

const MAX_NAME = 40;
const MAX_KEY = 500;
const MAX_MODELS = 50;
const MAX_MODEL_NAME = 100;

export function readName(value: unknown) {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > MAX_NAME) throw invalid("名稱為必填，最多 40 字");
  return name;
}
/** 沒填用供應者的網址 */
export function readUrl(kind: string, value: unknown) {
  const given = typeof value === "string" ? value.trim() : "";
  const url = given || defaultUrlOf(kind);
  if (!url) throw invalid("自訂 OpenAI 相容要填網址");
  const checked = checkModelUrl(url);
  if (!checked.ok) throw new ApiError(400, checked.code, checked.error);
  return url.replace(/\s+/g, "");
}
export function readModels(value: unknown) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw invalid("models 要是陣列");
  const given = value.map((model) => String(model || "").trim());
  const models = [...new Set(given.filter(Boolean))];
  if (
    models.length > MAX_MODELS ||
    models.some((model) => model.length > MAX_MODEL_NAME)
  )
    throw invalid("模型最多 50 個、每個最多 100 字");
  return models;
}
export function readKey(value: unknown) {
  const key = typeof value === "string" ? value.trim() : "";
  if (key.length > MAX_KEY) throw invalid("金鑰太長");
  return key;
}
export const lastFour = (key: string) => key.slice(-4);
