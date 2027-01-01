// 用範本開卡後的提醒：標題夠不夠長、每一段填了沒、是不是還留著範本的提示字
interface Template {
  id?: string;
  titlePrefix?: string;
  reason?: string;
  criteria?: string;
}
interface Section {
  /** 空的是整欄 */
  name: string;
  /** 在第幾行，畫面用來跳過去 */
  lineIndex: number;
  content: string;
}
interface CheckItem {
  key: string;
  field: "title" | "reason" | "criteria";
  section: string;
  ok: boolean;
  kind: "ok" | "title_short" | "empty" | "hint";
  label: string;
  detail: string;
  lineIndex: number;
}

const MIN_TITLE = 5;
/** 內建範本的英文版：英文介面填的是這些字，也要認得 */
const ENGLISH: Record<
  string,
  { reason: string; criteria: string } | undefined
> = {
  builtin_bug: {
    reason: "Steps to reproduce:\n1. \nExpected:\nActual:\nEnvironment:",
    criteria: "Following the steps no longer fails\nAdd a test",
  },
  builtin_feature: {
    reason: "Problem to solve:\nWho uses it:",
    criteria: "Acceptance criteria:\n1. ",
  },
};
const ENGLISH_SECTIONS: Record<string, string | undefined> = {
  重現步驟: "steps to reproduce",
  預期: "expected",
  實際: "actual",
  環境: "environment",
  要解決的問題: "problem to solve",
  誰會用: "who uses it",
  驗收條件: "acceptance criteria",
};

/** 切成「名稱：內容」一段一段；一段都沒有就是整欄 */
function sectionsOf(text: string): Section[] {
  const sections: { name: string; lineIndex: number; lines: string[] }[] = [];
  for (const [lineIndex, line] of text.split(/\r?\n/).entries()) {
    const [, name = "", rest = ""] =
      /^\s*([^：:\n]{1,30})[：:]\s*(.*)$/.exec(line) ?? [];
    // 「1:」是編號，不是段落
    if (name && !/^\d+$/.test(name.trim()))
      sections.push({ name: name.trim(), lineIndex, lines: [rest] });
    else sections.at(-1)?.lines.push(line);
  }
  if (!sections.length)
    return [{ name: "", lineIndex: 0, content: text.trim() }];
  return sections.map(({ name, lineIndex, lines }) => ({
    name,
    lineIndex,
    content: lines.join("\n").trim(),
  }));
}
function findSection(sections: Section[], name: string) {
  if (!name) return sections[0];
  const names = [name.toLowerCase(), ENGLISH_SECTIONS[name]];
  return sections.find((section) => names.includes(section.name.toLowerCase()));
}
/** 去掉編號、項目符號和空行，剩下真的有寫的 */
const written = (content: string) =>
  content
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:\d+\s*[.、)）]|[-*•])\s*/, "").trim())
    .filter(Boolean)
    .join("\n");

function checkTitle(prefix: string, title: string): CheckItem {
  const start = prefix.trim();
  const trimmed = title.trim();
  const own = trimmed.startsWith(start)
    ? trimmed.slice(start.length).trim()
    : trimmed;
  const ok = own.length >= MIN_TITLE;
  const detail = "標題（前綴後至少 5 個字）";
  return {
    key: "title",
    field: "title",
    section: "標題",
    ok,
    kind: ok ? "ok" : "title_short",
    label: ok ? "標題前綴後有寫內容" : detail,
    detail,
    lineIndex: 0,
  };
}
function checkField(
  template: Template,
  field: "reason" | "criteria",
  text: string,
): CheckItem[] {
  const hints = String(template[field] || "");
  if (!hints.trim()) return [];
  const english = ENGLISH[template.id ?? ""]?.[field];
  const englishHints = english ? sectionsOf(english) : [];
  const given = sectionsOf(text);
  return sectionsOf(hints).map(({ name, content }, i) => {
    const section = name || (field === "criteria" ? "完成條件" : "原因");
    const found = findSection(given, name);
    const answer = written(found?.content ?? "");
    const isHint =
      !!name &&
      [content, englishHints[i]?.content ?? ""].map(written).includes(answer);
    const kind = !answer ? "empty" : isHint ? "hint" : "ok";
    const label = {
      ok: `${section}已填寫`,
      empty: `${section}（空白）`,
      hint: `${section}（還是範本提示字）`,
    }[kind];
    return {
      key: `${field}:${section}`,
      field,
      section,
      ok: kind === "ok",
      kind,
      lineIndex: found?.lineIndex ?? 0,
      label,
      detail: label,
    };
  });
}

/** 只提醒，不擋；不看範本存的 checks */
export function evaluateTemplateChecks(
  template: Template,
  {
    title = "",
    reason = "",
    criteria = "",
  }: { title?: string; reason?: string; criteria?: string } = {},
) {
  const items = [
    checkTitle(String(template.titlePrefix || ""), String(title || "")),
    ...checkField(template, "reason", String(reason || "")),
    ...checkField(template, "criteria", String(criteria || "")),
  ];
  const failed = items.filter(({ ok }) => !ok);
  return {
    passed: items.length - failed.length,
    total: items.length,
    items,
    failed,
  };
}
