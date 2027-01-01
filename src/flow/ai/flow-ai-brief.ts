// 目前的流程寫成給 AI 看的樣子：只有名稱和結構，長的截短
import { oneLine, STEP_KINDS } from "./flow-ai-prompt.ts";
import { isDecision, isV2 } from "../flow-rules.ts";
import { isOneOf } from "../settings/flow-step-input.ts";
import type { Decision, Step, Who } from "../flow-types.ts";

const MAX_STEPS = 40;
export type StepKind = (typeof STEP_KINDS)[number];
/** AI 看的、提的都是這個格式 */
export interface StepBrief {
  name: string;
  kind: StepKind | "decision";
  after?: string[];
  lines: string[];
  suggest?: string;
  answers?: { label: string; end?: true }[];
}
type Named = { id: string; name: string };

export function kindOf(step: Step | null | undefined): StepBrief["kind"] {
  if (isDecision(step)) return "decision";
  return isOneOf(step?.action, STEP_KINDS) ? step.action : "custom";
}
export const linesOf = (step: Step | null | undefined) =>
  (isV2(step) && step.text?.lines) || [];

/** 誰選、誰直接選、先建議的是誰、有哪些答案 */
export function decisionBrief(
  { who, ai, suggest, options }: Decision,
  people: readonly Named[],
): Pick<StepBrief, "lines" | "suggest" | "answers"> {
  const mention = (target: Who) => {
    if (target.kind === "lead") return "@專案負責人";
    if (target.kind === "requester") return "@提出的人";
    const person =
      target.kind === "person" && people.find(({ id }) => id === target.id);
    return `@${(person && person.name) || target.id}`;
  };
  return {
    lines: [
      ...(who?.length ? [`${who.map(mention).join(" 和 ")} 選`] : []),
      ...(ai?.who ? [`${mention(ai.who)} 直接選`] : []),
    ],
    ...(suggest ? { suggest: mention(suggest) } : {}),
    answers: (options ?? []).map(({ label, end }) => ({
      label: oneLine(label, 30),
      ...(end ? { end: true } : {}),
    })),
  };
}
/** 接在哪幾步後面；單純接上一步就不寫 */
function afterOf(step: Step, i: number, steps: Step[]) {
  if (!i) return {};
  const previous = steps[i - 1];
  const before = step.dependsOn ?? [];
  const isPlain =
    before.length === 1 && before[0] === previous.id && !isDecision(previous);
  if (isPlain) return {};
  const after = before.flatMap((id) => {
    const source = steps.find((other) => other.id === id);
    const name = oneLine(source?.name, 40);
    if (!name) return [];
    if (!isDecision(source)) return [name];
    const chosen = (isV2(step) && step.via?.[id]) || [];
    return chosen.map((optionId) => {
      const option = source.decision?.options?.find(
        (other) => other.id === optionId,
      );
      return `${name}=${oneLine(option?.label, 30)}`;
    });
  });
  return { after };
}
export const flowBrief = (
  steps: Step[],
  people: readonly Named[] = [],
): StepBrief[] =>
  steps.slice(0, MAX_STEPS).map((step, i, all) => ({
    name: oneLine(step.name, 40),
    kind: kindOf(step),
    ...afterOf(step, i, all),
    ...(isDecision(step)
      ? decisionBrief(step.decision, people)
      : {
          lines: linesOf(step)
            .slice(0, 40)
            .map(({ text }) => oneLine(text, 200)),
        }),
  }));
