// 舊流程複製成新版時，把步驟寫成打的字。只有 flow-copy.ts 用，所以只寫那時會有的：技能、誰做、先問、要交
import { nameOf, type TextContext } from "./flow-mentions.ts";
import { ITEM_NAMES, TEXT_LIMITS } from "./flow-text-items.ts";
import type {
  AskAction,
  CheckCondition,
  LineRef,
  NewStep,
  SkillRef,
  StepTodo,
  TextLine,
  Who,
} from "../flow-types.ts";

export type WritableStep = Pick<
  NewStep,
  "assignee" | "assignees" | "skills" | "actions"
> & { conditions: { pass: readonly CheckCondition[] } };

const skillLine = (skills: SkillRef[]) => {
  const names = skills.map(({ name, version }) =>
    version ? `${name}@${version}` : name,
  );
  return `用技能 ${names.join("、")}`;
};
const itemsLine = ({ items }: CheckCondition) => {
  const names = items.map(({ key, label }) =>
    key === "written" ? label : ITEM_NAMES[key] || label,
  );
  return `要交 ${names.join("、")}`;
};

export function toText(
  step: WritableStep,
  context: TextContext,
): { lines: TextLine[] } {
  const lines: TextLine[] = [];
  const at = (who: Who) => `@${nameOf(who, context)}`;
  const list = (people: Who[], separator = "、") =>
    people.map(at).join(separator);
  const refOf = (who: Who): LineRef => ({ label: at(who), ...who });
  const add = (text: string, people: Who[] = []) =>
    lines.push({
      id: `l${lines.length + 1}`,
      text: text.slice(0, TEXT_LIMITS.text),
      ...(people.length ? { refs: people.map(refOf) } : {}),
    });

  const askLine = ({ who, mode, maxRounds, noAnswer }: AskAction) => {
    const people = list(who, mode === "all" ? "和" : "或");
    const rounds = maxRounds ? `，最多 ${maxRounds} 輪` : "";
    const assume = noAnswer === "assume" ? "，沒人答就照建議做" : "";
    return `先問 ${people}${rounds}${assume}`;
  };
  const addTodo = (todo: StepTodo) => {
    if (todo.type === "ask") add(askLine(todo), todo.who);
    else add(`整理成需求，${list(todo.confirm)} 確認後鎖版`, todo.confirm);
  };

  if (step.skills?.length) add(skillLine(step.skills));
  const owners = step.assignees?.length ? step.assignees : [step.assignee];
  add(`${list(owners)} 做`, owners);
  step.actions?.forEach(addTodo);
  for (const check of step.conditions.pass) add(itemsLine(check));
  return { lines };
}
