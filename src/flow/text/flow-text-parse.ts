// 把流程步驟打的字讀成規則：誰做、要交什麼、誰同意、退回哪裡。讀不懂的一行當成檢查項目
import { mentions, type TextContext } from "./flow-mentions.ts";
import { addChecks, type CheckLine } from "./flow-text-checks.ts";
import { TEXT_LIMITS } from "./flow-text-items.ts";
import { PATTERNS, withNumbers } from "./flow-text-patterns.ts";
import { readRule } from "./flow-text-rules.ts";
import { readSkills } from "./flow-text-skills.ts";
import type {
  ApproveCondition,
  AskAction,
  Back,
  GateCondition,
  HandInItem,
  IntakeAction,
  JudgeRule,
  SkillRef,
  TextLine,
  When,
  Who,
} from "../flow-types.ts";

/** 從哪一行來的 */
interface FromLine {
  lineId: string;
}
/** 畫面上可以按的改法：換成這段字，或當成檢查項目 */
export interface TextFix {
  label: string;
  as?: "check";
  text?: string;
  judge?: JudgeRule;
}
/** 要人看一下的一行 */
export interface TextProblem extends FromLine {
  code: string;
  message: string;
  fixes: TextFix[];
}
export type LineKind =
  | "skills"
  | "check"
  | "who"
  | "when"
  | "need"
  | "io"
  | "approve"
  | "gate"
  | "back"
  | "timeout"
  | "action";

export interface ParsedText {
  assignees: Who[];
  when: When;
  /** 開始前要有 */
  need: (HandInItem & FromLine)[];
  /** 要交 */
  io: (HandInItem & FromLine)[];
  gates: (Pick<GateCondition, "step" | "fact"> & FromLine)[];
  approve: (Pick<ApproveCondition, "who" | "mode" | "count"> & FromLine)[];
  back: (Back & FromLine) | null;
  timeout:
    | ({
        hours: number;
        notify: Who;
        then?: { hours: number; who: Who };
      } & FromLine)
    | null;
  checks: ({ text: string; judge: JudgeRule } & FromLine)[];
  actions: (AskAction | IntakeAction)[];
  skills: (SkillRef & FromLine)[];
  /** 每一行讀成哪一種；有問題的也算 */
  spans: ({ kind: LineKind } & FromLine)[];
  problems: TextProblem[];
  /** 目前沒有會提醒的 */
  warnings: TextProblem[];
}

export function parse(
  lines: readonly TextLine[],
  context: TextContext = {},
): ParsedText {
  const parsed: ParsedText = {
    assignees: [],
    when: "always",
    need: [],
    io: [],
    gates: [],
    approve: [],
    back: null,
    timeout: null,
    checks: [],
    actions: [],
    skills: [],
    spans: [],
    problems: [],
    warnings: [],
  };
  const checks: CheckLine[] = [];
  for (const line of lines.slice(0, TEXT_LIMITS.lines)) {
    const text = (line.text || "").slice(0, TEXT_LIMITS.text);
    if (!text.trim()) continue;
    const lineId = line.id;
    const isCheck = line.as === "check";
    const skills = isCheck ? null : PATTERNS.skills.exec(text.trim());
    if (skills) {
      parsed.spans.push({ lineId, kind: "skills" });
      readSkills(parsed, context, lineId, skills[1]);
      continue;
    }
    const found = mentions({ ...line, text }, context);
    const numbered = withNumbers(text, found);
    const isRule =
      !isCheck &&
      readRule({ parsed, context, lineId, text, numbered, mentions: found });
    if (isRule) continue;
    parsed.spans.push({ lineId, kind: "check" });
    checks.push({ lineId, text, mentions: found, judge: line.judge });
  }
  // 誰判要看這一步誰做、誰同意，所以最後才讀
  addChecks(parsed, context, checks);

  const { back } = parsed;
  const canReject =
    parsed.checks.length > 0 ||
    parsed.spans.some((span) => span.kind === "approve");
  if (back && !canReject)
    parsed.problems.push({
      lineId: back.lineId,
      code: "backNoApprove",
      message: "有寫退回，但這步沒有人同意、也沒有檢查項目，退回不會用到",
      fixes: [{ label: "當成檢查項目", as: "check" }],
    });
  return parsed;
}
