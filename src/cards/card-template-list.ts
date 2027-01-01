// 專案的卡片範本：內建兩種加上自己新增的。內建的改過才存，所以讀的時候要跟內建的合起來。不碰資料庫
import { invalid } from "../api.ts";

export const TEMPLATE_TYPES = ["工作", "阻塞", "決策"];
const RULES = [
  "none",
  "not_empty",
  "min_chars",
  "min_steps",
  "not_same_as",
] as const;
const MAX_CHECKS = 30;
const MAX_SECTION = 30;
const MAX_VALUE = 500;

/** 某一段要寫什麼才算填好 */
export interface TemplateCheck {
  field: "reason" | "criteria";
  /** 段落名稱，空的是整欄 */
  section: string;
  rule: (typeof RULES)[number];
  /** 至少幾字、幾步；not_same_as 是另一段的名稱 */
  value?: number | string;
  notEmpty?: boolean;
}
export interface CardTemplate {
  id: string;
  builtin: boolean;
  name: string;
  type: string;
  titlePrefix: string;
  reason: string;
  criteria: string;
  enabled: boolean;
  usedCount: number;
  checks: TemplateCheck[];
  createdBy?: string;
  createdByName?: string;
  createdAt?: string;
  updatedAt?: string;
}

const BUILTIN: CardTemplate[] = [
  {
    id: "builtin_bug",
    builtin: true,
    name: "🐞 Bug 回報",
    type: "工作",
    titlePrefix: "[Bug] ",
    reason: "重現步驟：\n1. \n預期：\n實際：\n環境：",
    criteria: "照重現步驟做不再出錯\n補一個測試",
    enabled: true,
    usedCount: 0,
    checks: [
      { field: "reason", section: "重現步驟", rule: "min_steps", value: 2 },
      { field: "reason", section: "預期", rule: "not_empty" },
      {
        field: "reason",
        section: "實際",
        rule: "not_same_as",
        value: "預期",
        notEmpty: true,
      },
      { field: "reason", section: "環境", rule: "not_empty" },
      { field: "criteria", section: "", rule: "none" },
    ],
  },
  {
    id: "builtin_feature",
    builtin: true,
    name: "✨ 功能",
    type: "工作",
    titlePrefix: "",
    reason: "要解決的問題：\n誰會用：",
    criteria: "驗收條件：\n1. ",
    enabled: true,
    usedCount: 0,
    checks: [
      {
        field: "reason",
        section: "要解決的問題",
        rule: "min_chars",
        value: 10,
      },
      { field: "reason", section: "誰會用", rule: "not_empty" },
      { field: "criteria", section: "驗收條件", rule: "min_steps", value: 1 },
    ],
  },
];
/** 內建的還可以用這些名字找 */
const OTHER_NAMES: Record<string, string[] | undefined> = {
  builtin_bug: [
    "🐞 bug 回報",
    "bug 回報",
    "🐞 bug report",
    "bug report",
    "bug",
  ],
  builtin_feature: ["✨ 功能", "功能", "✨ feature", "feature"],
};

export const builtinTemplate = (id: string) =>
  structuredClone(BUILTIN.find((template) => template.id === id));

/** 內建的在前，改過的用存的內容；沒有名字的壞資料不列 */
export function withBuiltins(saved: CardTemplate[] | null): CardTemplate[] {
  const list = Array.isArray(saved) ? saved : [];
  const own = new Map(list.map((template) => [template.id, template]));
  const builtin = BUILTIN.map((template) => {
    const changed = own.get(template.id);
    own.delete(template.id);
    return structuredClone({
      ...template,
      ...changed,
      id: template.id,
      builtin: true,
    });
  });
  const added = [...own.values()].filter(({ id, name }) => id && name);
  return [
    ...builtin,
    ...added.map((template) =>
      structuredClone({ ...template, builtin: false }),
    ),
  ];
}

const sameName = (name: string) => name.trim().toLowerCase();
const withoutEmoji = (name: string) =>
  name
    .replace(/^[\p{Extended_Pictographic}\uFE0F\u200D\s]+/u, "")
    .trim()
    .toLowerCase();
export const hasName = (template: CardTemplate, name: string) =>
  sameName(template.name) === name.toLowerCase();

/** 用代號或名稱找啟用中的範本：代號 → 名稱（表情符號可以省略）→ 內建的別名 */
export function findTemplate(list: CardTemplate[], query: string) {
  const wanted = String(query || "").trim();
  if (!wanted) return null;
  const enabled = list.filter((template) => template.enabled !== false);
  const name = wanted.toLowerCase();
  const plain = withoutEmoji(wanted);
  return (
    enabled.find(({ id }) => id === wanted) ??
    enabled.find(
      (template) =>
        sameName(template.name) === name ||
        withoutEmoji(template.name) === plain,
    ) ??
    enabled.find(({ id }) => {
      const others = OTHER_NAMES[id] ?? [];
      return others.includes(name) || others.includes(plain);
    }) ??
    null
  );
}

/** 不認得的欄位和規則換成預設，數字和要比較的段落不對才擋 */
export function readChecks(input: unknown): TemplateCheck[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) throw invalid("checks 需為陣列");
  if (input.length > MAX_CHECKS) throw invalid("檢核項目最多 30 個");
  return (input as (Record<string, unknown> | null)[]).map((given) => {
    const field = given?.field === "criteria" ? "criteria" : "reason";
    const section = String(given?.section || "")
      .trim()
      .slice(0, MAX_SECTION);
    const rule = RULES.find((name) => name === given?.rule) ?? "none";
    if (rule === "min_chars" || rule === "min_steps") {
      const value = Number(given?.value);
      if (!Number.isInteger(value) || value < 1 || value > MAX_VALUE)
        throw invalid(`${section || field} 的檢核數值需為 1～500 的整數`);
      return { field, section, rule, value };
    }
    if (rule !== "not_same_as") return { field, section, rule };
    const value = String(given?.value || "")
      .trim()
      .slice(0, MAX_SECTION);
    if (!value)
      throw invalid(`${section || field} 的「不能跟某段一樣」需指定比較段落`);
    return { field, section, rule, value, notEmpty: given?.notEmpty !== false };
  });
}
