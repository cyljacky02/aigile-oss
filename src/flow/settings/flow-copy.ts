// 把舊格式的流程複製成新格式的草稿，不存；原本的規則照搬成條件，人看過再存
import type {
  CheckCondition,
  Flow,
  HandInItem,
  NewStep,
  PassCondition,
  Step,
  TextLine,
} from "../flow-types.ts";

/** 只搬了要交的東西，還沒有審查 */
export interface CheckOnlyStep extends NewStep {
  conditions: { before: []; pass: CheckCondition[] };
}

const MAX_ID = 64;
const MAX_NAME = 100;

/** 舊的完成條件對應要交的東西 */
function handInOf({ completion, completionText }: Step): HandInItem | null {
  if (completion === "shaReported")
    return { key: "sha", label: "版本（40 碼 SHA）" };
  if (completion === "diffUploaded")
    return { key: "diff", label: "程式比較（腳本上傳）" };
  if (completion === "testsPassed")
    return { key: "tests", label: "測試報告與受測版本" };
  return completion === "written" && completionText
    ? { key: "written", label: completionText }
    : null;
}
/** 沒辦法直接照搬、要提醒人的 */
const notesOf = ({ name, skipWhen, completion }: Step) => [
  ...(skipWhen === "noDbChanges"
    ? [
        `「${name}」原本「沒改資料庫就跳過」：新版可以改設「只有動資料庫才走」（when: db），舊的跳過寫原因照用`,
      ]
    : []),
  ...(completion === "acceptancePassed"
    ? [`「${name}」原本由驗收結果完成：新版可以加「要人點頭」`]
    : []),
];

/** toText：把條件寫成打字版的字；沒給就只有條件 */
export function copyToV2(
  flow: Flow,
  takenIds: string[] = [],
  toText: ((step: CheckOnlyStep) => { lines: TextLine[] }) | null = null,
): { flow: Flow; notes: string[] } {
  let id = `${flow.id}-v2`.slice(0, MAX_ID);
  for (let count = 2; takenIds.includes(id); count++)
    id = `${flow.id.slice(0, MAX_ID - 6)}-v2-${count}`;

  const upgrade = (step: Step): NewStep => {
    const item = handInOf(step);
    const check: CheckCondition[] = item
      ? [{ id: "c1", type: "check", items: [item], onMissing: "block" }]
      : [];
    const draft: CheckOnlyStep = {
      ...step,
      version: 2,
      when: "always",
      conditions: { before: [], pass: check },
    };
    const review: PassCondition[] = step.review
      ? [{ id: "r1", type: "review" }]
      : [];
    const upgraded: NewStep = {
      ...draft,
      conditions: { before: [], pass: [...check, ...review] },
    };
    if (!toText) return upgraded;
    // 審查留在步驟的 review，不寫成字
    const { lines } = toText(draft);
    return { ...upgraded, text: { v: 1, lines } };
  };
  return {
    flow: {
      ...flow,
      id,
      name: `${flow.name}（新版）`.slice(0, MAX_NAME),
      isDefault: false,
      cardTypes: [],
      steps: flow.steps.map(upgrade),
    },
    notes: flow.steps.flatMap(notesOf),
  };
}
