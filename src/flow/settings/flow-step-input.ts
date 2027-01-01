// 檢查步驟設定時共用的：送來的內容還不能信，讀出來才有型別
import type { Check, Owner, Who } from "../flow-types.ts";

/** 專案現在有的連線、腳本 */
export interface KnownConnections {
  conns: ReadonlySet<string>;
  scripts: ReadonlySet<string>;
  /** 已經拿掉，但原本的通知還可以留著的連線 */
  keptHookConns?: ReadonlySet<string>;
}
/** 檢查時要對照的名單。members 含 AI；humans 只有人 */
export interface StepRules {
  check: Check;
  members: ReadonlySet<string>;
  humans: ReadonlySet<string>;
  roles: ReadonlySet<string>;
  /** 每張卡各做（card）還是整批；不認得的值由 flow-check-step.ts 擋 */
  scope: unknown;
  /** null 是不查，讀舊資料用 */
  ext?: KnownConnections | null;
}
export type Input = Record<string, unknown>;

export const CONDITION_ID = /^[A-Za-z0-9_-]{1,32}$/;
export const STEP_ID = /^[A-Za-z0-9_-]{1,64}$/;

export const isInput = (value: unknown): value is Input =>
  !!value && typeof value === "object" && !Array.isArray(value);
export const isMissing = (value: unknown): value is undefined | null =>
  value === undefined || value === null;
export const isText = (value: unknown, pattern: RegExp): value is string =>
  typeof value === "string" && pattern.test(value);
export const isOneOf = <const Choice extends string>(
  value: unknown,
  choices: readonly Choice[],
): value is Choice => choices.some((choice) => choice === value);
export const isWithin = (
  value: unknown,
  min: number,
  max: number,
): value is number =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= min &&
  value <= max;
export const isList = (
  value: unknown,
  min: number,
  max: number,
): value is unknown[] =>
  Array.isArray(value) && value.length >= min && value.length <= max;
export const isUnique = (values: unknown[]) =>
  new Set(values).size === values.length;
/** 去掉頭尾空白；不是文字就是空的 */
export const trimmed = (value: unknown) =>
  typeof value === "string" ? value.trim() : "";

export function readInput(value: unknown, check: Check): Input {
  check(isInput(value), "Expected a workflow object");
  return value;
}

/** 指名的人或角色要在專案裡 */
export function isKnownOwner(
  { kind, id }: Input,
  { members, roles }: Pick<StepRules, "members" | "roles">,
): boolean {
  if (typeof id !== "string") return false;
  return kind === "person" ? members.has(id) : roles.has(id);
}
export function readWho(value: unknown, rules: StepRules): Who {
  const who = readInput(value, rules.check);
  const { kind, id } = who;
  if (kind === "lead" || kind === "requester") return { kind };
  rules.check(
    isOneOf(kind, ["person", "role"]) && typeof id === "string",
    "Pick a person, a role or the project lead",
  );
  rules.check(isKnownOwner(who, rules), "Unknown person or role");
  return { kind, id };
}
export const isOwner = (who: Who): who is Owner =>
  who.kind === "person" || who.kind === "role";
/** 認得出是同一個人或角色 */
export const whoKey = ({ kind, id }: Who) => `${kind}/${id || ""}`;
