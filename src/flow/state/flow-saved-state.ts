// card_flows.state 存的欄和那一句話，和換成給人看的樣子
import type { People } from "../../api.ts";
import { personRef } from "../cards/flow-approvers.ts";
import type { PersonRef } from "../flow-card-types.ts";
import type { FlowStatus } from "./flow-status.ts";
import type { AfterFlow } from "../flow-types.ts";

export interface SavedState extends Omit<FlowStatus, "kind"> {
  kind: string;
  /** 跟著母卡結束的，母卡的編號 */
  parent?: string;
  /** 走完了，在等人選母卡 */
  pickParent?: true;
  parentOptions?: AfterFlow;
  /** 上游改版的卡 */
  card?: string;
  ownerId?: string | null;
  /** 要用技能的 AI，叫醒前先同步 */
  skillTurns?: object[];
  releaseBatch?: string;
}
type Ref = PersonRef;
/** 給人看的：id 換成名字 */
export interface StateView extends Omit<
  SavedState,
  "ownerId" | "skillTurns" | "waits" | "doers" | "doneBy" | "stoppedBy" | "ai"
> {
  owner?: Ref | null;
  waits?: Ref[];
  doers?: Ref[];
  doneBy?: Ref;
  stoppedBy?: Ref;
  ai?: { result: string | null; by: Ref | null };
}
export function stateView(text: string, people: People): StateView | null {
  let saved: SavedState;
  try {
    saved = JSON.parse(text) as SavedState;
  } catch {
    return null;
  }
  const { ownerId, waits, doers, doneBy, stoppedBy, ai, ...rest } = saved;
  delete rest.skillTurns;
  const ref = (id: string) => personRef(people, id);
  // 一樣的位置放回去，回應的欄位順序才不會變
  const order = Object.keys(saved).filter(
    (name) => name !== "ownerId" && name !== "skillTurns",
  );
  const view: StateView = {
    ...rest,
    ...("ownerId" in saved ? { owner: ownerId ? ref(ownerId) : null } : {}),
    ...(waits ? { waits: waits.map(ref) } : {}),
    ...(doers ? { doers: doers.map(ref) } : {}),
    ...(doneBy ? { doneBy: ref(doneBy) } : {}),
    ...(stoppedBy ? { stoppedBy: ref(stoppedBy) } : {}),
    ...(ai ? { ai: { ...ai, by: ai.by ? ref(ai.by) : null } } : {}),
  };
  const names = new Set([...order, ...Object.keys(view)]);
  return Object.fromEntries(
    [...names].flatMap((name) => {
      const value = view[name as keyof StateView];
      return value === undefined ? [] : [[name, value]];
    }),
  ) as unknown as StateView;
}
