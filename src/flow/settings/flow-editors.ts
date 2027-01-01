// 不是專案負責人、但被指定能改某條流程的人：只能改那條的名稱和步驟內容
import { SYSTEM_ACTIONS } from "../flow-select.ts";
import type { Flow, FlowSettings, NewStep } from "../flow-types.ts";

/** 只有專案負責人能改 */
const LEAD_ONLY = [
  "isDefault",
  "emergency",
  "cardTypes",
  "after",
  "editors",
] as const;

/** 欄位順序不同也算一樣 */
const plain = (value: unknown) =>
  JSON.stringify(value, (_, inner: unknown) =>
    inner && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(
          Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : inner,
  );
const isSame = (one: unknown, other: unknown) => plain(one) === plain(other);
/** 平台的動作要誰同意、自動步驟、對外通知 */
const guarded = ({ steps }: Flow) => [
  ...steps
    .filter(({ action }) => SYSTEM_ACTIONS.has(action))
    .map(({ id, action, approval }) => [id, action, approval]),
  // 舊格式不該有這兩個，有的話也不能放過
  ...steps.flatMap((step) => {
    const { id, auto, hooks } = step as NewStep;
    return auto || hooks?.length ? [[id, auto ?? null, hooks ?? null]] : [];
  }),
];

/** 回傳不能存的原因；null 是可以 */
export function editorProblem(
  before: FlowSettings,
  after: FlowSettings,
  mayEdit: (flow: Flow) => boolean,
) {
  if (
    after.mode !== before.mode ||
    !isSame(after.repositories, before.repositories) ||
    !isSame(after.typeDefaults ?? {}, before.typeDefaults ?? {})
  )
    return "整個專案的設定只有專案負責人能改";
  const idsOf = ({ flows }: FlowSettings) => flows.map(({ id }) => id);
  if (!isSame(idsOf(after), idsOf(before)))
    return "新增、移除、重排流程只有專案負責人能做";
  for (const [index, old] of before.flows.entries()) {
    const flow = after.flows[index];
    if (!mayEdit(old)) {
      if (!isSame(flow, old)) return `你不能改「${old.name}」這條流程`;
      continue;
    }
    if (
      LEAD_ONLY.some((name) => !isSame(flow[name] ?? null, old[name] ?? null))
    )
      return `「${old.name}」的哪些卡走、結束之後、誰能改只有專案負責人能改`;
    if (!isSame(guarded(flow), guarded(old)))
      return `「${old.name}」的提交、推、遷移、部署、自動步驟與對外通知只有專案負責人能改`;
  }
  return null;
}
