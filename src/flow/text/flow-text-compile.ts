// 把讀好的流程文字換成步驟要存的欄位。條件的 id 就是那一行的 id
import type { ParsedText } from "./flow-text-parse.ts";
import type {
  Conditions,
  HandInItem,
  NewStep,
  SkillRef,
} from "../flow-types.ts";

export type CompiledText = Required<
  Pick<NewStep, "when" | "actions" | "conditions">
> & { assignees: ParsedText["assignees"]; skills: SkillRef[] };

/** 寫在同一行的幾樣東西算同一個條件 */
function byLine(items: ParsedText["io"]): [string, HandInItem[]][] {
  const lines = new Map<string, HandInItem[]>();
  for (const { lineId, key, label } of items) {
    const line = lines.get(lineId) ?? [];
    line.push({ key, ...(label ? { label } : {}) });
    lines.set(lineId, line);
  }
  return [...lines];
}

function passOf(parsed: ParsedText): Conditions["pass"] {
  return [
    ...parsed.gates.map(({ lineId, fact, step }) => ({
      id: lineId,
      type: "gate" as const,
      fact,
      step,
    })),
    ...byLine(parsed.io).map(([id, items]) => ({
      id,
      type: "check" as const,
      items,
      onMissing: "block" as const,
    })),
    ...parsed.checks.map(({ lineId, text, judge }) => ({
      id: lineId,
      type: "judge" as const,
      text,
      judge,
    })),
    ...parsed.approve.map(({ lineId, who, mode, count }) => ({
      id: lineId,
      type: "approve" as const,
      who,
      mode,
      ...(count ? { count } : {}),
    })),
  ];
}

export function compile(parsed: ParsedText): CompiledText {
  const { assignees, when, skills, actions, need, back, timeout } = parsed;
  return {
    assignees,
    when,
    skills: skills.map(({ name, version }) => ({ name, version })),
    actions,
    conditions: {
      before: byLine(need).map(([id, items]) => ({
        id,
        type: "require",
        items,
        onMissing: "block",
      })),
      pass: passOf(parsed),
      // 沒寫也存，整步共用一個退回和次數
      back: {
        to: back?.to ?? "prev",
        max: back?.max ?? null,
        ...(back?.escalate ? { escalate: back.escalate } : {}),
      },
      ...(timeout
        ? {
            trouble: {
              timeout: {
                hours: timeout.hours,
                notify: timeout.notify,
                ...(timeout.then ? { then: timeout.then } : {}),
              },
            },
          }
        : {}),
    },
  };
}
