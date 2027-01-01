// 讀卡片上一步的條件：過了沒、還缺哪幾樣。條件怎麼算見 flow-state.ts
import type { CardStep } from "../flow-card-types.ts";
import type { ConditionState, ItemState } from "../flow-condition-types.ts";

/** 某一種條件的狀態 */
export type ConditionOf<Type extends ConditionState["type"]> = Extract<
  ConditionState,
  { type: Type }
>;

/** 過了，或人放行了 */
export const isPassed = ({ state }: ConditionState): boolean =>
  state === "passed" || state === "released";
export const conditionsOf = <Type extends ConditionState["type"]>(
  { conditions = [] }: Pick<CardStep, "conditions">,
  ...types: Type[]
) =>
  conditions.filter((condition): condition is ConditionOf<Type> =>
    types.some((type) => type === condition.type),
  );
/** 這個條件還沒交的東西 */
export const missingItems = ({
  items,
  missing,
}: {
  items: ItemState[];
  missing: string[];
}) => items.filter(({ ref }) => missing.includes(ref));
/** 正在走的步驟：輪到了、還沒過 */
export const isLive = ({ status, removed }: CardStep) =>
  ["ready", "review", "stuck"].includes(status) && !removed;
