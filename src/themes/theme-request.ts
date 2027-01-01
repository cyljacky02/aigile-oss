// 請自己的 AI 設計配色的一件任務：有哪些欄位、過期沒、怎麼顯示、讀 AI 交回的內容
import {
  MAX_DESCRIPTION,
  MAX_NAME,
  readText,
  type Draft,
} from "./theme-check.ts";
import {
  DEFAULT_DARK,
  DEFAULT_LIGHT,
  isObject,
  normalizeRadius,
  readColors,
} from "./theme-colors.ts";
import { extractJson } from "./theme-text.ts";

const LIFETIME_MS = 30 * 60_000;

export interface Job {
  id: string;
  humanId: string;
  humanName: string;
  aiId: string;
  aiName: string;
  /** 私訊放在哪個專案 */
  project: string;
  prompt: string;
  refinePrompt: string;
  /** 要修改的上一版 */
  previous: object | null;
  status: "sent" | "received" | "done" | "error" | "cancelled";
  createdAt: string;
  createdMs: number;
  receivedAt: string | null;
  completedAt: string | null;
  durationSec: number | null;
  result: object | null;
  error: object | null;
}
export const isActive = (job: Job | null): job is Job =>
  !!job &&
  (job.status === "sent" || job.status === "received") &&
  Date.now() - job.createdMs < LIFETIME_MS;
/** 名稱、說明沒寫，就用使用者的描述 */
export const nameTheme = ({ name, description }: Draft, prompt: string) => ({
  name: readText(name, MAX_NAME) || prompt.slice(0, MAX_NAME),
  description:
    readText(description, MAX_DESCRIPTION) || prompt.slice(0, MAX_DESCRIPTION),
});
export const secondsSince = (time: number) =>
  Math.max(1, Math.round((Date.now() - time) / 1000));

export function readPrevious(given: unknown) {
  if (!isObject(given)) return null;
  const name = readText(given.name, MAX_NAME);
  const description = readText(given.description, MAX_DESCRIPTION);
  const { light, dark } = given;
  const isSet = (colors: unknown) => !!colors && typeof colors === "object";
  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    radius: normalizeRadius(given.radius),
    ...(isSet(light) ? { light: readColors(light, DEFAULT_LIGHT) } : {}),
    ...(isSet(dark) ? { dark: readColors(dark, DEFAULT_DARK) } : {}),
  };
}
/** 配色可以直接給、包在 theme 裡，或是一段含 JSON 的 text */
export function readSubmitted(body: unknown): Draft {
  const given = isObject(body) ? body : {};
  if (isObject(given.theme)) return { ...given, ...given.theme };
  const isText = typeof given.text === "string" && !given.light && !given.dark;
  return (isText && extractJson(given.text as string)) || given;
}

/** 給畫面的樣子 */
export function viewJob(job: Job, aiOnline: boolean) {
  const end = job.completedAt ? Date.parse(job.completedAt) : Date.now();
  return {
    jobId: job.id,
    aiId: job.aiId,
    aiName: job.aiName,
    prompt: job.prompt,
    refinePrompt: job.refinePrompt,
    status: job.status,
    createdAt: job.createdAt,
    receivedAt: job.receivedAt,
    completedAt: job.completedAt,
    elapsedSec: Math.max(0, Math.floor((end - job.createdMs) / 1000)),
    durationSec: job.durationSec,
    aiOnline,
    result: job.result,
    error: job.error,
  };
}
