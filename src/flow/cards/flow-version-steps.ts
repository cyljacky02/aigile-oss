// 換流程版本時，舊版的步驟對到新版的哪一步、設定有沒有變
import type { StepMark } from "../flow-card-types.ts";
import { isV2 } from "../flow-rules.ts";
import type { Step } from "../flow-types.ts";

/** 舊步驟 → 新步驟：代號一樣，再來名稱和動作一樣，最後只看做過的紀錄名稱 */
export function mapSteps(old: Step[], marks: StepMark[], next: Step[]) {
  const map = new Map<string, string>();
  const used = new Set<string>();
  const pair = (from: string, to: Step | undefined) => {
    if (!to) return;
    map.set(from, to.id);
    used.add(to.id);
  };
  const find = (matches: (step: Step) => boolean) =>
    next.find((step) => !used.has(step.id) && matches(step));
  for (const { id } of old)
    pair(
      id,
      next.find((step) => step.id === id),
    );
  for (const { id, name, action } of old)
    if (!map.has(id))
      pair(
        id,
        find((step) => step.name === name && step.action === action),
      );
  for (const { step_id: id, name } of marks)
    if (!map.has(id) && name)
      pair(
        id,
        find((step) => step.name === name),
      );
  return map;
}
/** 名稱、代號、前後順序以外的設定 */
export const settingsOf = (step: Step) =>
  JSON.stringify({
    ...step,
    id: undefined,
    name: undefined,
    dependsOn: undefined,
  });
/** 條件和同意 */
export const checksOf = (step: Step) =>
  JSON.stringify([isV2(step) ? step.conditions : undefined, step.approval]);
