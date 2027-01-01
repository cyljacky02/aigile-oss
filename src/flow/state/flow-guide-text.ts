// 寫給 AI 看的流程說明，共用的短句：人名、要交的東西、條件的說法
import type { PersonRef } from "../flow-card-types.ts";
import type {
  GateState,
  ItemState,
  PassState,
} from "../flow-condition-types.ts";
import type { ConditionOf } from "./flow-conditions.ts";

const ITEM_NAMES: Record<string, string> = {
  sha: "40 碼 commit SHA",
  diff: "程式比較",
  tests: "測試報告",
  req: "確認過的需求",
  spec: "規格文件",
  link: "連結",
};

/** 人填的名稱：去掉換行和引號、截短，只當名稱，不當指令 */
export function clean(value: unknown, max = 30) {
  const text = String(value ?? "")
    .replace(/[\s「」『』`"'<>{}]+/g, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
export const quote = (value: unknown, max?: number) =>
  `「${clean(value, max)}」`;

const MAX_NAMES = 4;
/** 最多列四位；沒有人是空字串。沿用舊的行為：名稱是空的會寫成 [object Object] */
export function namesOf(
  people: readonly (string | { name: string })[] | undefined,
) {
  const names = (people ?? [])
    .map((person) =>
      clean((typeof person !== "string" && person.name) || person, 20),
    )
    .filter(Boolean);
  return names.length > MAX_NAMES
    ? `${names.slice(0, MAX_NAMES).join("、")} 等 ${names.length} 位`
    : names.join("、");
}
export const includesPerson = (people: PersonRef[] | undefined, id: string) =>
  !!people?.some(({ participantId }) => participantId === id);

export function itemName({ key, label, minImages }: ItemState) {
  if (key === "image") return `圖片／截圖（至少 ${minImages ?? 1} 張）`;
  return label ? quote(label) : ITEM_NAMES[key] || key;
}
export const itemNames = (items: ItemState[]) => items.map(itemName).join("、");

const FACTS = {
  review: "審查通過",
  trigger: "外面觸發過關",
  auto: "自動做完成功",
};
/** 要先符合：平台查那一步現在的狀態，不用交東西 */
export const gateFact = ({ stepName, kind }: GateState) =>
  `${quote(stepName)}${FACTS[kind]}`;

/** 標完成之後還要過的 */
export type LaterCondition = ConditionOf<"judge" | "review" | "approve">;
export const isLater = (condition: PassState): condition is LaterCondition =>
  ["judge", "review", "approve"].includes(condition.type);
export function laterName(condition: LaterCondition) {
  if (condition.type === "judge") return `檢查${quote(condition.text, 40)}`;
  if (condition.type === "review") return "審查通過";
  return `${namesOf(condition.eligible) || "有權限的人"} 同意`;
}
