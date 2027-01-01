// 要交的東西交齊沒：開始前要有的看前面步驟交的，做完要交的看這一步自己交的
import type { StepEvent } from "../flow-card-types.ts";
import type {
  CheckState,
  ItemState,
  Report,
  RequireState,
} from "../flow-condition-types.ts";
import { isSha, parseValue } from "./flow-progress.ts";
import { countReportImages } from "./flow-report-images.ts";
import { markOf, type StateContext } from "./flow-state-context.ts";
import type {
  CheckCondition,
  HandInItem,
  RequireCondition,
} from "../flow-types.ts";

/** 代號：自己寫的依序是 written:1、written:2…，其他跟 key 一樣 */
function withRefs(items: HandInItem[]): ItemState[] {
  let written = 0;
  return items.map((item) => ({
    ...item,
    ref: item.key === "written" ? `written:${++written}` : item.key,
  }));
}

/** 一步交過的，退回作廢的不算；沒給條件就是整步 */
function reportsIn(
  { events, isLive, nameOf }: StateContext,
  stepId: string,
  conditionId?: string,
) {
  const isMine = (event: StepEvent) =>
    event.ev === "report" &&
    event.step_id === stepId &&
    (!conditionId || event.condition_id === conditionId);
  return events
    .filter((event) => isMine(event) && isLive(event))
    .map((event): Report => {
      const fields = parseValue<Report>(event.value);
      const { key = "" } = fields;
      return { ...fields, key, by: nameOf(event.by_id), at: event.at };
    });
}

const newestFirst = (left: { at: string }, right: { at: string }) =>
  String(right.at).localeCompare(String(left.at));

export interface HandedBefore {
  reports: Report[];
  sha: string | null;
}
/** 前面的步驟交的。before 是前面所有步驟的 id */
export function handedBefore(
  before: Set<string>,
  context: StateContext,
): HandedBefore {
  const { flow, marks, versions } = context;
  const reports = flow.steps
    .filter(({ id }) => before.has(id))
    .flatMap(({ id }) => reportsIn(context, id));
  // 需求鎖版就算交了「確認過的需求」
  for (const { void: isVoid, stepId, version, by, at } of versions)
    if (!isVoid && before.has(stepId))
      reports.push({
        key: "req",
        ref: "req",
        value: `第 ${version} 版`,
        by: by[0],
        at,
      });
  const [reported] = reports
    .filter(({ key, value }) => key === "sha" && isSha(value))
    .sort(newestFirst);
  const [marked] = marks
    .filter(
      ({ step_id, sha }) =>
        before.has(step_id) && sha && markOf(context, step_id),
    )
    .sort(newestFirst);
  return { reports, sha: reported?.value || marked?.sha || null };
}

/** 交的內容夠不夠 */
function isEnough(item: ItemState, { value, docs }: Report) {
  if (item.key === "sha") return isSha(value);
  if (item.key === "image")
    return countReportImages(docs) >= (item.minImages ?? 1);
  return !!String(value || "").trim() || !!docs?.length;
}
const sameRef = (item: ItemState, { ref }: Report) => ref === item.ref;
/** 前面的步驟編號不一樣，自己寫的要比名稱；以前交的沒有名稱才比代號 */
const sameLabel = (item: ItemState, report: Report) =>
  item.key === "written" && report.label !== undefined
    ? report.key === "written" && report.label === item.label
    : (report.ref || report.key) === item.ref;

function missingFrom(items: ItemState[], isIn: (item: ItemState) => boolean) {
  const missing = items.filter((item) => !isIn(item));
  return {
    state: missing.length ? ("missing" as const) : ("passed" as const),
    missing: missing.map(({ ref }) => ref),
  };
}

export function requireState(
  condition: RequireCondition,
  { reports, sha }: HandedBefore,
  { diffDone }: StateContext,
): RequireState {
  const items = withRefs(condition.items);
  const isIn = (item: ItemState) => {
    if (item.key === "diff") return diffDone(sha);
    // 版本也可以是標完成時帶的
    if (item.key === "sha" && sha) return true;
    return reports.some(
      (report) => sameLabel(item, report) && isEnough(item, report),
    );
  };
  return {
    id: condition.id,
    type: "require",
    items,
    onMissing: condition.onMissing,
    ...missingFrom(items, isIn),
  };
}

export function checkState(
  condition: CheckCondition,
  stepId: string,
  shaBefore: string | null,
  canReport: boolean,
  context: StateContext,
): CheckState {
  const { diffDone, diffVersions } = context;
  const reports = reportsIn(context, stepId, condition.id);
  const own = reports.findLast(
    ({ ref, value }) => ref === "sha" && isSha(value),
  );
  const sha = own?.value || shaBefore;
  const items = withRefs(condition.items);
  const isIn = (item: ItemState) =>
    item.key === "diff"
      ? diffDone(sha)
      : reports.some(
          (report) => sameRef(item, report) && isEnough(item, report),
        );
  const result = missingFrom(items, isIn);
  const uploaded = [
    ...new Set(diffVersions.map(([version]) => version).filter(Boolean)),
  ];
  const isOtherVersion =
    sha && result.missing.includes("diff") && uploaded.length;
  return {
    id: condition.id,
    type: "check",
    items,
    onMissing: condition.onMissing,
    ...result,
    ...(isOtherVersion ? { diffMismatch: { expected: sha, uploaded } } : {}),
    reported: reports.map(({ ref, key, value, docs, by, at }) => ({
      ref,
      key,
      value,
      ...(docs ? { docs } : {}),
      by,
      at,
    })),
    canReport,
  };
}
