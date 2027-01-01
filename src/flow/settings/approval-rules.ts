// 專案「要先問的事」的內容：有哪些事、可以怎麼問、哪種比較鬆。不碰資料庫
import { invalid } from "../../api.ts";

/** 平台固定的八件；前四件有流程步驟，可以在卡片上按同意 */
const IN_FLOW = ["commit", "pushMain", "deploy", "migrate"];
const ACTIONS = [
  ...IN_FLOW,
  "deleteData",
  "publishOrPay",
  "personalData",
  "otherCards",
];
/** 怎麼問 → 多嚴，數字小的比較鬆 */
const STRICTNESS = {
  existing: 4, // 照目前規則
  card: 4, // 在卡片流程按
  group: 4, // 在群組請示按
  agent: 3, // 在 AI 視窗問
  announce: 2, // 先公告
  notify: 1, // 不用先問，做完通知
};
export type AskMethod = keyof typeof STRICTNESS;
const MAX_CUSTOM = 30;
const MAX_NAME = 80;

export interface AskRule {
  id: string;
  method: AskMethod;
}
/** 專案自己加的事 */
export interface CustomRule {
  name: string;
  method: AskMethod;
}
/** 存起來的；rules 只有跟預設不同的 */
export interface AskRules {
  revision: number;
  rules: AskRule[];
  custom: CustomRule[];
  changeId?: string;
}

export const isInFlow = (id: string) => IN_FLOW.includes(id);
export const defaultMethod = (id: string, flowV2: boolean): AskMethod =>
  id === "commit" && flowV2 ? "card" : "existing";
const isLooser = (before: AskMethod, after: AskMethod) =>
  STRICTNESS[after] < STRICTNESS[before];
const isMethod = (value: unknown): value is AskMethod =>
  typeof value === "string" && Object.hasOwn(STRICTNESS, value);

/** 八件都列出來，沒設的補預設 */
export function fullRules(saved: AskRules, flowV2: boolean) {
  const methods = new Map(saved.rules.map(({ id, method }) => [id, method]));
  return {
    revision: saved.revision,
    flowV2,
    custom: saved.custom,
    rules: ACTIONS.map((id) => ({
      id,
      method: methods.get(id) ?? defaultMethod(id, flowV2),
    })),
  };
}

export function readRules(body: Record<string, unknown> | null) {
  const { rules, custom } = body ?? {};
  if (
    !Array.isArray(rules) ||
    rules.length !== ACTIONS.length ||
    !Array.isArray(custom) ||
    custom.length > MAX_CUSTOM
  )
    throw invalid("請交八件內建規則，自訂事項上限為 30 件");
  const given = new Map(
    (rules as (Partial<AskRule> | null)[]).map((rule) => [
      rule?.id,
      rule?.method,
    ]),
  );
  const names = new Set<string>();
  return {
    rules: ACTIONS.map((id) => {
      const method = given.get(id);
      if (!isMethod(method) || (method === "card" && !isInFlow(id)))
        throw invalid("這個事項不支援選擇的確認方式");
      return { id, method };
    }),
    custom: (
      custom as (Partial<Record<keyof CustomRule, unknown>> | null)[]
    ).map((rule) => {
      const name = typeof rule?.name === "string" ? rule.name.trim() : "";
      const sameName = name.normalize("NFKC").toLowerCase(); // 全形半形、大小寫算同一個
      if (!name || name.length > MAX_NAME || names.has(sameName))
        throw invalid("自訂事項需要不重複的名稱，最多 80 字");
      const method = rule?.method;
      if (!isMethod(method) || method === "card")
        throw invalid("自訂事項不支援選擇的確認方式");
      names.add(sameName);
      return { name, method };
    }),
  };
}

/** 改了哪些、有沒有放寬、有沒有收緊。沒設過的自訂事項比照目前規則 */
export function compareRules(
  before: Pick<AskRules, "rules" | "custom">,
  after: Pick<AskRules, "rules" | "custom">,
) {
  const changed = after.rules.filter(
    ({ method }, i) => method !== before.rules[i].method,
  );
  const pairs = (list: CustomRule[], other: CustomRule[]) => {
    const methods = new Map(other.map(({ name, method }) => [name, method]));
    return list.map(({ name, method }) => ({
      method,
      other: methods.get(name) ?? ("existing" as const),
    }));
  };
  const kept = new Set(after.custom.map(({ name }) => name));
  const removed = before.custom.filter(({ name }) => !kept.has(name));
  const methodBefore = new Map(
    before.rules.map(({ id, method }) => [id, method]),
  );
  const moves = [
    ...changed.map(({ id, method }) => ({
      other: methodBefore.get(id) ?? "existing",
      method,
    })),
    ...pairs(after.custom, before.custom),
  ];
  return {
    changed,
    customChanged:
      JSON.stringify(after.custom) !== JSON.stringify(before.custom),
    loosened:
      moves.some(({ other, method }) => isLooser(other, method)) ||
      removed.some(({ method }) => method !== "existing"),
    tightened:
      moves.some(({ other, method }) => isLooser(method, other)) ||
      removed.some(({ method }) => isLooser("existing", method)),
  };
}
