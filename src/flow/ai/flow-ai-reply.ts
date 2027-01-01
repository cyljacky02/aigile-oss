// AI 的回答（用了哪個工具、帶什麼）變成對話裡的一則。雲端模型和本機 AI 用同一套檢查
import { listOf, oneLine } from "./flow-ai-prompt.ts";
import {
  buildProposal,
  resolveNext,
  type ProposalContext,
} from "./flow-ai-proposal.ts";
import type {
  AfterStage,
  Message,
  NextFlow,
  Proposal,
} from "./flow-ai-session.ts";
import type { Member } from "./flow-ai-decision.ts";
import { isInput } from "../settings/flow-step-input.ts";

const MAX_TEXT = 2000;
const MAX_NOTES = 20;
const MAX_OPTIONS = 4;

/** 用了哪個工具；args 是 AI 寫的，還不能信 */
export interface ToolCall {
  name?: string;
  args?: unknown;
}
export interface Answer {
  /** 沒用工具，只回字 */
  call: ToolCall | undefined;
  text?: string;
  at: string;
  /** 沒有照格式回時怎麼說 */
  badFormat: string;
}

const nextText = ({ flow, title }: NextFlow) =>
  `結束之後請人選母卡（流程：${flow}${title ? `，標題：${title}` : ""}）`;
function readProposal<Someone extends Member>(
  args: Record<string, unknown>,
  context: ProposalContext<Someone>,
  stage: AfterStage,
): Proposal | null {
  const { steps, dropped, reselect, warnings } = buildProposal(args, context);
  if (!steps.length) return null;
  const { next, warning } = resolveNext(args.next, stage);
  return {
    steps,
    why: oneLine(args.why, 600),
    dropped: dropped.slice(0, MAX_NOTES),
    reselect: reselect.slice(0, MAX_NOTES),
    warnings: [...(warning ? [warning] : []), ...warnings].slice(0, MAX_NOTES),
    ...(next ? { next } : {}),
  };
}
/** 之後的對話給 AI 看的，不用整份提案 */
function memoOf({ steps, why, next }: Proposal) {
  const names = steps.map(({ name }) => name).join(" → ");
  return `（我提了流程：${names}。${next ? `${nextText(next)}。` : ""}理由：${why}）`;
}

export function readAnswer<Someone extends Member>(
  { call, text: said, at, badFormat }: Answer,
  context: ProposalContext<Someone>,
  stage: AfterStage,
): Message {
  const text = String(said || "").slice(0, MAX_TEXT);
  const message: Message = { from: "ai", at, text };
  if (!call) return message;
  const args = isInput(call.args) ? call.args : {};
  if (call.name !== "propose_flow") {
    const question = oneLine(args.question, 400);
    const options = listOf(args.options)
      .map((option) => oneLine(option, 80))
      .filter(Boolean)
      .slice(0, MAX_OPTIONS);
    return {
      ...message,
      text: [text, question].filter(Boolean).join("\n"),
      options,
    };
  }
  const proposal = readProposal(args, context, stage);
  if (proposal)
    return {
      ...message,
      text: text || "排好了，你看看：",
      proposal,
      memo: memoOf(proposal),
    };
  return {
    ...message,
    text: Array.isArray(args.steps)
      ? text || "我排不出步驟，再說一下誰做什麼？"
      : badFormat,
  };
}
