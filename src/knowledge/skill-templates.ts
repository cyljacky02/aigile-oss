// 內建範本技能：跟著程式走、所有專案共用、不能被專案改掉原本。
// 專案的 leader／管理員在技能庫按「套用」，把範本複製成本專案技能（可以先改內容再上架），之後照一般技能同步給 AI。規則：
//   - 只放說明文件（SKILL.md），不含腳本；不寫任何團隊、人名、平台專屬說法
//   - 中英各一份，套用時照介面語言給
//   - 改內容時 version 加 1：已套用的專案會看到「範本有新版」，自己決定要不要更新，改過的內容不會被自動覆蓋
import * as quality from "./skill-templates-quality.ts";
import * as teamwork from "./skill-templates-teamwork.ts";

/** SKILL.md 開頭 metadata 裡的這一行記著來自哪個範本、第幾版（Agent Skills 規格的欄位，Claude Code、Codex 都接受） */
export const TEMPLATE_MARK = "aigile-template";
/** 只是畫面分組，改了不用加版本 */
export const TEMPLATE_CATEGORIES = ["git", "quality", "handoff", "security"];

interface TemplateText {
  title: string;
  description: string;
  /** Markdown */
  body: string;
}
export interface TemplateSource {
  name: string;
  version: number;
  icon: string;
  category: string;
  /** 專案裡有這些角色的 AI 就推薦；空的是每個專案都適用 */
  roles: string[];
  zh: TemplateText;
  en: TemplateText;
}
export const SKILL_TEMPLATES: TemplateSource[] = [
  teamwork.commitConvention,
  teamwork.handoverFormat,
  teamwork.reportAndAsk,
  quality.testingRules,
  quality.codeReviewChecklist,
  quality.securityChecklist,
  teamwork.kbCuration,
];
export const templateByName = (name: string) =>
  SKILL_TEMPLATES.find((template) => template.name === name) ?? null;

const skillFile = (
  { name, version }: TemplateSource,
  { description, body }: TemplateText,
) => `---
name: ${name}
description: ${description}
metadata:
  ${TEMPLATE_MARK}: ${name}@${version}
---
${body.trim()}
`;
/** 一種語言的範本；不認得的語言給中文 */
export function templateIn(
  template: TemplateSource,
  language: string | null | undefined,
) {
  const { name, version, icon, category, roles } = template;
  const words = language === "en" ? template.en : template.zh;
  const { title, description } = words;
  const text = skillFile(template, words);
  return { name, version, title, description, text, icon, category, roles };
}

const MARK = new RegExp(
  `${TEMPLATE_MARK}:\\s*([a-z0-9]+(?:-[a-z0-9]+)*)@(\\d+)`,
);
/** 從 SKILL.md（或技能 files 欄的 JSON 文字）認出來自哪個範本；沒有是 null */
export function templateMarkOf(text: string | null | undefined) {
  const found = MARK.exec(text ?? "");
  return found ? { name: found[1], version: Number(found[2]) } : null;
}
