// 給 AI 的回應精簡版（回應會進 AI 的上下文，之後每次呼叫都重讀）。
// MCP 預設用這裡的版本，full=true 回原本的；REST 帶 brief=1 用同一份（網頁不帶，照舊）。只挑欄位，不改資料、不查資料庫。
const CARD_LOG = 5;
const CARD_MSGS = 10;
const LIST_NEXT = 60;

interface Named {
  name?: string;
  participantId?: string;
}
interface FlowSettings {
  revision?: unknown;
  mode?: unknown;
  flows?: {
    id: string;
    name: string;
    isDefault?: boolean;
    emergency?: boolean;
    steps?: unknown[];
  }[];
  repositories?: unknown[] | null;
}
interface Step {
  stepId: string;
  name?: string;
  status?: string;
  phase?: unknown;
  dependsOn?: string[];
  assignee?: (Named & { role?: string }) | null;
  doer?: Named | null;
  auto?: unknown;
}
interface FlowView {
  versions?: unknown[];
  requirement?: { version: unknown; text: unknown } | null;
}
interface CardDetail {
  log?: { at: string; by?: Named | null; via?: string; text: string }[];
  messageIds?: string[];
  workflow?: { steps?: Step[] | null; flowV2?: FlowView | null } | null;
}
interface CardItem {
  cardId: string;
  title: string;
  status: string;
  type?: string;
  project?: string | null;
  owner?: Named | null;
  flow?: { stepName?: string; role?: string } | null;
  next?: string;
  blocker?: string;
  waitFor?: Named | string | null;
  staleHint?: unknown;
  parent?: unknown;
  childCount?: number;
  doneChildCount?: number;
  boardOrder?: number;
  updatedAt?: string;
}
interface Task {
  cardId?: string | null;
  title?: string | null;
}
interface Member extends Named {
  shortCode?: string;
  role?: string;
  memberType?: string;
  isOnline?: boolean;
  standby?: unknown;
  status?: Task | null;
  aiState?: { currentTask?: Task | null } | null;
  pendingCount?: number;
  tokenExpired?: boolean;
  intro?: unknown;
}
interface Team {
  members: Member[];
  unanswered?: { participantId?: string }[];
  decisions?: unknown[];
  untrusted_content?: string[];
}

function cut(value: unknown, max: number) {
  const text = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
const isEmpty = (value: unknown) =>
  value === null ||
  value === undefined ||
  value === "" ||
  (Array.isArray(value) && !value.length);
const isObject = (value: unknown): value is object =>
  !!value && typeof value === "object";

export const isBrief = (url: URL) =>
  ["1", "true"].includes(url.searchParams.get("brief") ?? "");

/** aigile_me：流程設定只留名稱與版本（全文要 full） */
export function slimMe<Me extends object>(me: Me) {
  const { projectWorkflows } = (me ?? {}) as {
    projectWorkflows?: Record<string, FlowSettings>;
  };
  if (!projectWorkflows) return me;
  const names = Object.entries(projectWorkflows).map(([project, settings]) => {
    const { revision, mode, flows, repositories } = settings;
    return [
      project,
      {
        revision,
        mode,
        flows: (flows ?? []).map(
          ({ id, name, isDefault, emergency, steps }) => ({
            id,
            name,
            ...(isDefault ? { isDefault: true } : {}),
            ...(emergency ? { emergency: true } : {}),
            steps: (steps ?? []).length,
          }),
        ),
        ...(repositories?.length ? { repositories } : {}),
      },
    ];
  });
  return {
    ...me,
    projectWorkflows: Object.fromEntries(names) as object,
    note: "流程設定只列名稱與版本；要整條流程帶 full=true。每張卡輪到哪一步看 aigile_card_get 的 workflow.next。",
  };
}

const LIVE = ["ready", "review", "waiting"];
/** 輪到的步驟（還沒過、也不是還沒輪到）與緊接在後的步驟，一步一行 */
function nearSteps(steps: Step[]) {
  const live = steps.filter(({ status }) => LIVE.includes(status ?? ""));
  const ids = new Set(live.map(({ stepId }) => stepId));
  const after = steps.filter(
    ({ stepId, status, dependsOn }) =>
      !ids.has(stepId) &&
      status === "pending" &&
      dependsOn?.some((id) => ids.has(id)),
  );
  return [...live, ...after].map((step) => {
    const { stepId, name, status, phase, assignee, doer, auto } = step;
    return {
      stepId,
      name,
      status,
      ...(phase ? { phase } : {}),
      ...(assignee ? { assignee: assignee.role || assignee.name } : {}),
      ...(doer ? { doer: doer.name } : {}),
      ...(auto ? { auto } : {}),
    };
  });
}
function slimFlow({ versions, requirement, ...rest }: FlowView) {
  return {
    ...rest,
    ...(requirement
      ? {
          requirement: { version: requirement.version, text: requirement.text },
        }
      : {}),
    ...(versions && versions.length > 1
      ? { requirementVersions: versions.length }
      : {}),
  };
}
const LEFT_OUT = [
  "legacyId",
  "log",
  "messageIds",
  "workflow",
  "createdAt",
  "boardMovedAt",
];
/** aigile_card_get：流程只帶輪到的與下一步（完整 steps 要 full）；紀錄只帶最近幾筆；空欄位不帶 */
export function slimCard(card: object): object {
  if (!isObject(card)) return card;
  const { workflow, ...detail } = card as CardDetail;
  const log = detail.log ?? [];
  const messageIds = detail.messageIds ?? [];
  const kept = Object.entries(card).filter(
    ([name, value]) => !LEFT_OUT.includes(name) && !isEmpty(value),
  );
  const { steps, flowV2, ...flow } = workflow ?? {};
  return {
    ...Object.fromEntries(kept),
    ...(log.length
      ? {
          log: log.slice(0, CARD_LOG).map(({ at, by, via, text }) => ({
            at,
            by: by?.name,
            ...(via ? { via } : {}),
            text,
          })),
        }
      : {}),
    ...(log.length > CARD_LOG ? { logTotal: log.length } : {}),
    ...(messageIds.length ? { messageIds: messageIds.slice(-CARD_MSGS) } : {}),
    ...(messageIds.length > CARD_MSGS
      ? { messageTotal: messageIds.length }
      : {}),
    ...(workflow
      ? {
          workflow: {
            ...flow,
            ...(steps
              ? { steps: nearSteps(steps), stepsTotal: steps.length }
              : {}),
            ...(flowV2 ? { flowV2: slimFlow(flowV2) } : {}),
          },
        }
      : {}),
    note: "精簡版：流程只列輪到的與下一步、紀錄只列最近幾筆；要整條流程與全部紀錄帶 full=true。",
  };
}

/** 每張一列（原因、完成條件要 full 或讀那張卡） */
function slimCardItem(card: CardItem) {
  const { type, owner, flow, next, blocker, waitFor, parent } = card;
  return {
    cardId: card.cardId,
    title: card.title,
    status: card.status,
    ...(type && type !== "工作" ? { type } : {}),
    project: card.project,
    ...(owner ? { owner: owner.name, ownerId: owner.participantId } : {}),
    ...(flow
      ? { flow: [flow.stepName, flow.role].filter(Boolean).join("／") }
      : {}),
    ...(next ? { next: cut(next, LIST_NEXT) } : {}),
    ...(blocker ? { blocker: cut(blocker, LIST_NEXT) } : {}),
    ...(waitFor
      ? { waitFor: (typeof waitFor === "object" && waitFor.name) || waitFor }
      : {}),
    ...(card.staleHint ? { stale: true } : {}),
    ...(parent ? { parent } : {}),
    ...(card.childCount
      ? { childCount: card.childCount, doneChildCount: card.doneChildCount }
      : {}),
    ...(card.boardOrder !== undefined ? { boardOrder: card.boardOrder } : {}),
    updatedAt: card.updatedAt,
  };
}
/** aigile_cards */
export function slimCardList(body: { items: CardItem[] }): object {
  if (!Array.isArray(body?.items)) return body;
  return { ...body, items: body.items.map(slimCardItem) };
}

const taskLine = ({ cardId, title }: Task) =>
  [cardId, cut(title, LIST_NEXT)].filter(Boolean).join(" ");
/** aigile_team：每人一列（不帶 backlog）；沒回的只留問我的 */
export function slimTeam(body: Team, meId: string | undefined): object {
  if (!Array.isArray(body?.members)) return body;
  const members = body.members.map((member) => {
    const { name, shortCode, status, aiState, pendingCount, intro } = member;
    const task = aiState?.currentTask;
    return {
      participantId: member.participantId,
      name: shortCode ? `${name}（${shortCode}）` : name,
      role: member.role,
      memberType: member.memberType,
      ...(member.isOnline ? { isOnline: true } : {}),
      ...(member.standby ? { standby: true } : {}),
      ...(status?.title ? { doing: taskLine(status) } : {}),
      ...(task?.title ? { currentTask: taskLine(task) } : {}),
      ...(pendingCount ? { pendingCount } : {}),
      ...(member.tokenExpired ? { tokenExpired: true } : {}),
      ...(intro ? { intro } : {}),
    };
  });
  const { decisions, untrusted_content } = body;
  const all = body.unanswered ?? [];
  const mine = all.filter(({ participantId }) => participantId === meId);
  const others = all.length - mine.length;
  return {
    members,
    ...(mine.length ? { unanswered: mine } : {}),
    ...(others ? { unansweredOthers: others } : {}),
    ...(decisions?.length ? { decisions } : {}),
    untrusted_content: [
      ...new Set([...(untrusted_content ?? []), "doing", "currentTask"]),
    ],
  };
}
