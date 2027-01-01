// 存流程時把打的字變成條件：伺服器自己解析，送來的條件不採用，免得兩邊不一樣
import { ApiError } from "../../api.ts";
import { check, fieldsOf } from "../settings/flow-check-values.ts";
import type { TextContext } from "./flow-mentions.ts";
import { readLines } from "../settings/flow-step-lines.ts";
import { compile } from "./flow-text-compile.ts";
import { parse, type ParsedText } from "./flow-text-parse.ts";
import type { StepAction } from "../flow-types.ts";

type Place = { flowId: unknown; stepId: unknown };
export type TextWarning = Place & ParsedText["warnings"][number];

const hasText = (step: unknown) => {
  const { version, text } = fieldsOf(step);
  return version === 2 && !!text;
};

/** 有寫錯的一次全部列出來 */
export function compileFlowText(
  input: Record<string, unknown>,
  context: Pick<TextContext, "people" | "roles" | "skills">,
) {
  const problems: (Place & ParsedText["problems"][number])[] = [];
  const warnings: TextWarning[] = [];
  if (!Array.isArray(input.flows)) return { input, warnings };

  function compileStep(
    step: Record<string, unknown>,
    flowId: unknown,
    steps: { id: string; name: string }[],
  ) {
    const lines = readLines(step.text, check);
    const parsed = parse(lines, {
      ...context,
      steps,
      stepId: step.id as string,
      action: step.action as StepAction,
    });
    const place = { flowId, stepId: step.id };
    problems.push(...parsed.problems.map((item) => ({ ...place, ...item })));
    warnings.push(...parsed.warnings.map((item) => ({ ...place, ...item })));
    const { assignees, ...rules } = compile(parsed);
    return {
      ...step,
      text: { v: 1, lines },
      ...rules,
      // 沒寫誰做，就照送來的
      ...(assignees.length ? { assignee: assignees[0], assignees } : {}),
    };
  }
  const flows = (input.flows as unknown[]).map((flow) => {
    const { id, steps } = fieldsOf(flow);
    if (!Array.isArray(steps) || !steps.some(hasText)) return flow;
    const names = steps.map(fieldsOf).map((step) => ({
      id: step.id as string,
      name: String(step.name ?? ""),
    }));
    return {
      ...fieldsOf(flow),
      steps: steps.map((step: unknown) =>
        hasText(step) ? compileStep(fieldsOf(step), id, names) : step,
      ),
    };
  });
  if (problems.length)
    throw new ApiError(
      400,
      "FLOW_TEXT",
      `有幾行要你看一下：${problems
        .slice(0, 5)
        .map(({ message }) => message)
        .join("；")}`,
      { problems },
    );
  return { input: { ...input, flows }, warnings };
}
