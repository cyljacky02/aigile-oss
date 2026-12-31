// 一張卡走流程的型別：發生過的事（事件、標記），和算出來的每一步狀態。流程設定本身見 flow-types.ts
import type { Person } from "./api.ts";
import type { card_step_events, card_steps } from "./db/schema.ts";
import type { BackState, ConditionState } from "./flow-condition-types.ts";
import type {
  AutoStep,
  DecisionOption,
  Owner,
  RuleFallback,
  Step,
  StepText,
  When,
  Who,
} from "./flow-types.ts";

// ---------- 發生過的事 ----------
/** 回報、同意、退回、選答案……依 seq 排好 */
export type StepEvent = typeof card_step_events.$inferSelect;
/** 一步標了完成或跳過 */
export type StepMark = Pick<
  typeof card_steps.$inferSelect,
  "step_id" | "name" | "status" | "revision" | "reason" | "sha" | "by_id" | "at"
>;
/** 退回、換版、跳步之後要重來的步驟 → 從哪一筆事件起算 */
export interface Resets {
  seq: Map<string, number>;
  at: Map<string, string>;
  /** 只看換版 */
  version: Map<string, number>;
}
export interface CardSize {
  size: "major" | "minor";
  touchesDb: boolean;
}
/** 決策點選的答案 */
export interface Choice {
  optionId: string;
  label: string;
  by: string;
  at: string;
  reason: string | null;
  seq: number;
  onBehalf?: string;
  /** 不在名單裡的負責人代選 */
  proxy?: boolean;
  jump?: boolean;
  suggested?: unknown;
  ai?: boolean;
  /** 改選之前是 AI、規則選的；was 是當時的答案 */
  aiWas?: object;
  rulesWas?: object;
  was?: string;
  rules?: boolean;
  ruleIndex?: number;
  ruleReason?: string;
}

// ---------- 人 ----------
export interface PersonRef {
  participantId: string;
  name: string;
}
/** 誰、什麼時候、為什麼 */
export interface Handled {
  by: PersonRef;
  at: string;
  reason: string;
}
export interface Vote extends PersonRef {
  at: string;
  /** 代理誰同意的 */
  onBehalf?: string;
  messageId?: string;
  via?: "protect";
}
/** 可以按的位子：自己的，或代理別人的 */
export interface Seat {
  ownerId: string;
  actorId: string;
  transfer?: boolean;
  delegationId?: string;
  from?: string | null;
  until?: string | null;
}
/** flow-delegation.js 的 approvalSeats：加上代理之後，誰能按、還差誰 */
export interface Seats {
  eligible: PersonRef[];
  /** 看的人自己能按的 */
  choices: Seat[];
  pending: PersonRef[];
  delegates?: Seat[];
}
export type Delegations = Record<
  string,
  {
    id: string;
    toId: string;
    scope?: string;
    from?: string | null;
    until?: string | null;
  }
>;

// ---------- 先問問題、收件整理的狀態（flow-qa.js 算的） ----------
export interface TodoState {
  id: string;
  type: "intake" | "ask";
  state:
    | "todo"
    | "waiting"
    | "answered"
    | "fix"
    | "confirming"
    | "escalated"
    | "done";
  openId: string | null;
  rounds: {
    id: string;
    answers?: { by: PersonRef }[];
    confirms?: { by: PersonRef; onBehalf?: string }[];
  }[];
  who?: PersonRef[];
  confirmers: PersonRef[];
  maxRounds: number | null;
  roundsUsed: number;
}
/** 鎖過的需求版本 */
export interface LockedVersion {
  version: number;
  stepId: string;
  actionId: string | null;
  at: string;
  by: PersonRef[];
  text?: string;
  points?: object[];
  release?: { by: PersonRef; reason: string };
  void?: boolean;
}

// ---------- 決策點、自動步驟的狀態 ----------
/** AI 沒選，改請人：沒有 AI、不在了、登入過期、說不確定、太久 */
export interface Handoff {
  why: "none" | "gone" | "token" | "declined" | "late";
  reason?: string;
  at?: string;
}
export interface DecisionState {
  options: DecisionOption[];
  who: PersonRef[];
  choices: Seat[];
  delegates?: Seat[];
  chosen: object | null;
  suggestion: {
    optionId: string;
    label: string;
    by: PersonRef;
    reason: string;
    at: string;
  } | null;
  suggester?: Owner;
  suggesters?: string[];
  open: boolean;
  canChoose: boolean;
  proxy: boolean;
  needsReason: boolean;
  canSuggest: boolean;
  /** 改選會影響的步驟 */
  range: string[];
  ai?: {
    who: PersonRef | null;
    waitMin: number;
    since: string | null;
    due: string | null;
    turn: boolean;
    handoff: Handoff | null;
  };
  rules?: { fallback: RuleFallback; count: number; unmatched: boolean };
}
/** 還沒送、正在跑、失敗等重跑、失敗、成功、人放行 */
export type AutoPhase =
  "idle" | "running" | "queued" | "failed" | "ok" | "released";
export interface AutoProgress {
  state: AutoPhase;
  tries: number;
  /** 第幾輪：上次重跑或作廢的事件 seq */
  gen: number;
  result: string | null;
  failKind: string | null;
  link: string | null;
  reason: string | null;
  at: string | null;
  byId: string | null;
  run: string | null;
}
export interface AutoState {
  type: AutoStep["type"];
  /** 連線或腳本的 id */
  ref?: string;
  reply?: "status" | "callback";
  state: AutoPhase;
  tries: number;
  maxTries: number;
  gen: number;
  run: string | null;
  open: boolean;
  at: string | null;
  result?: string;
  link?: string;
  failKind?: string;
  reason?: string;
  fail: Who;
  deciders: string[];
  canDecide: boolean;
  // ---- 下面是 flow-ext.js、approvals.js 補的
  launcher?: { name: string; online: boolean };
  lastError?: string;
  deciderNames?: Record<string, string>;
}

// ---------- 一步的狀態 ----------
/** before 還不能開始、doing 做、choose 選、pass 等條件過、done 過了 */
export type StepPhase = "before" | "doing" | "choose" | "pass" | "done";
/** flow-state.ts 算的一步。status：null 是照前面的步驟算 pending 或 ready */
export interface StepState {
  status: "done" | "skipped" | "notRun" | "stuck" | "review" | null;
  phase: StepPhase;
  when: When;
  conditions: ConditionState[];
  /** 這一步標過完成或跳過 */
  mark?: boolean;
  actions?: TodoState[];
  /** 條件 id → 退回幾次 */
  backCount?: Record<string, number>;
  text?: StepText;
  back?: BackState["back"] & { count: number };
  /** 退回超過上限的條件 */
  escalated?: string | null;
  stopped?: Handled;
  held?: Handled;
  /** 退回之前的回報和同意 */
  history?: object[];
  /** 做的人就是同意的人，不用先標完成 */
  noDoer?: boolean;
  /** 這張卡為什麼不走這一步 */
  notRun?: string;
  /** 決策點沒選到這一條 */
  branch?: boolean;
  kind?: "decision";
  decision?: DecisionState;
  auto?: AutoState;
}

/** 做這一步的人：指名的有 name，角色列出擔任的人 */
export type AssigneeView =
  | (PersonRef & { role?: undefined })
  | { role: string; names: string[]; name?: undefined };
/** 指定的技能現在能不能用；installed 之後的是這隻 AI 裝了哪一版 */
export interface SkillState {
  name: string;
  version: number | null;
  fixed: boolean;
  available: boolean;
  latest: number | null;
  hasScripts: boolean;
  installed?: boolean;
  installedVersion?: number | null;
}
/** 卡片內容的一步（approvals.js 的 cardWorkflow）：設定、標記，再加上算好的狀態 */
export interface CardStep extends Omit<
  Partial<StepState>,
  "status" | "decision" | "auto"
> {
  stepId: string;
  name: string;
  status:
    "pending" | "ready" | "review" | "stuck" | "done" | "skipped" | "notRun";
  action?: Step["action"];
  version?: 2;
  dependsOn?: string[];
  assignee?: AssigneeView;
  assignees?: AssigneeView[];
  notes?: string;
  at?: string;
  by?: PersonRef;
  /** 流程改版拿掉的步驟，只剩紀錄 */
  removed?: boolean;
  decision?: DecisionState | null;
  auto?: AutoState | null;
  skills?: SkillState[];
  /** 現在指定給誰（flow-assign.js） */
  doer?: PersonRef & { how?: string; by?: PersonRef };
  canAssign?: boolean;
}

/** 看卡片的人；背景重算時沒有 */
export type CardViewer = Pick<Person, "id" | "kind"> | null | undefined;
/** 成員 id → 顯示用的人 */
export type NameOf = (id: string) => PersonRef;
