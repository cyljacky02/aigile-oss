// 打字版流程的上限，和要交的東西的名稱
import type { HandInItem, ItemKey } from "../flow-types.ts";

export const TEXT_LIMITS = { lines: 40, text: 200, hours: 720 };

/** written 用自己取的名稱；image 在打字版寫不出來 */
type NamedItem = Exclude<ItemKey, "written" | "image">;
export const ITEM_NAMES: Readonly<Partial<Record<ItemKey, string>>> = {
  sha: "版本（SHA）",
  diff: "程式比較",
  tests: "測試報告",
  req: "確認過的需求",
  spec: "規格文件",
  link: "連結",
};
/** 打的字（小寫）是哪一樣東西 */
const KEYS: Record<string, NamedItem | undefined> = {
  版本: "sha",
  sha: "sha",
  "版本（sha）": "sha",
  "版本(sha)": "sha",
  commit: "sha",
  程式比較: "diff",
  diff: "diff",
  測試報告: "tests",
  確認過的需求: "req",
  規格文件: "spec",
  規格: "spec",
  連結: "link",
};

export const isKnownItem = (text: string) => !!KEYS[text.toLowerCase()];

/** 認得的用固定名稱，其他是自己取名的 */
export function itemFrom(text: string): HandInItem {
  const label = text.trim().slice(0, 100);
  const key = KEYS[label.toLowerCase()];
  return key ? { key, label: ITEM_NAMES[key] } : { key: "written", label };
}

/** 用頓號或逗號隔開的幾樣東西 */
export const splitItems = (text: string) =>
  text
    .split(/[、，,]/)
    .map((part) => part.trim())
    .filter(Boolean);
