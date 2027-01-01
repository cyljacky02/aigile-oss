// 讀一行流程文字時共用的：這一行的內容、裡面 @ 了誰、怎麼記問題
import { uniqueWho, type Mention, type TextContext } from "./flow-mentions.ts";
import { mentionMessage } from "./flow-text-checks.ts";
import type { LineKind, ParsedText, TextFix } from "./flow-text-parse.ts";
import { mentionNumbers } from "./flow-text-patterns.ts";
import type { Who } from "../flow-types.ts";

export interface RuleLine {
  parsed: ParsedText;
  context: TextContext;
  lineId: string;
  text: string;
  /** 每個 @ 換成編號的這一行，見 flow-text-patterns.ts */
  numbered: string;
  mentions: Mention[];
}

export const AS_CHECK: TextFix = { label: "當成檢查項目", as: "check" };

export const mark = ({ parsed, lineId }: RuleLine, kind: LineKind) =>
  parsed.spans.push({ lineId, kind });
export const problem = (
  { parsed, lineId }: RuleLine,
  code: string,
  message: string,
  fixes: TextFix[] = [AS_CHECK],
) => {
  parsed.problems.push({ lineId, code, message, fixes });
};
const mentionsIn = (line: RuleLine, part?: string) =>
  mentionNumbers(part).map((number) => line.mentions[number]);
export const whoIn = (line: RuleLine, part?: string): Who[] =>
  uniqueWho(mentionsIn(line, part).flatMap(({ who }) => who ?? []));

/** 這一段有認不出來的 @ 就記下來，這一行不算規則 */
export function hasBadMention(line: RuleLine, part?: string): boolean {
  const bad = mentionsIn(line, part).find((mention) => mention.problem);
  if (!bad?.problem) return false;
  problem(line, bad.problem, mentionMessage(bad));
  return true;
}
export const isCount = (count: number, max: number) =>
  count >= 1 && count <= max;
