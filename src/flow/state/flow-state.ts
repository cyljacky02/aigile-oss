// 一張卡走流程時每一步現在的狀態。不讀資料庫，要的東西都由 flow-card-state.ts 給；舊格式的步驟不在結果裡
import { isDecision, isV2, runs } from "../flow-rules.ts";
import { stateContext, type StateInput } from "./flow-state-context.ts";
import { decisionState } from "./flow-state-decision.ts";
import {
  inOrder,
  pathTo,
  unchosenState,
  wrongSizeState,
} from "./flow-state-order.ts";
import { workState } from "./flow-state-step.ts";

export function computeV2(input: StateInput) {
  const context = stateContext(input);
  const { size, closed, dead, states, versions, choices } = context;
  const walks = runs(size);
  // 前面的先算：後面的要看前面過了沒
  for (const step of inOrder(context)) {
    const { id } = step;
    const path = pathTo(step, context);
    if (path === "dead") {
      dead.add(id);
      states.set(id, unchosenState(step, context));
      continue;
    }
    const depsOk = path === "live";
    if (!isV2(step)) {
      if (context.oldClosed(id)) closed.add(id);
      continue;
    }
    if (!walks(step)) {
      states.set(id, wrongSizeState(step, context));
      if (depsOk) closed.add(id);
      continue;
    }
    const state = isDecision(step)
      ? decisionState(step, depsOk, context)
      : workState(step, depsOk, context);
    states.set(id, state);
    if (state.status === "done" || state.status === "skipped") closed.add(id);
  }
  return { steps: states, size, runs: walks, versions, dead, choices };
}
export type FlowState = ReturnType<typeof computeV2>;
