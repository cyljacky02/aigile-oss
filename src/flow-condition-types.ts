// 一張卡走流程時，每個條件的狀態：交了沒、判了沒、誰同意了。這一步整體的狀態見 flow-card-types.ts
import type { Handled, PersonRef, Seats, Vote } from "./flow-card-types.ts";
import type {
  Back,
  GateCondition,
  HandInItem,
  JudgeMode,
  OnMissing,
  Who,
} from "./flow-types.ts";

/** ref：這一條的代號，written 是 written:1、written:2…，其他跟 key 一樣 */
export type ItemState = HandInItem & { ref: string };
export interface RequireState {
  id: string;
  type: "require";
  items: ItemState[];
  onMissing: OnMissing;
  state: "missing" | "passed";
  missing: string[];
}
export interface GateState {
  id: string;
  type: "gate";
  fact: GateCondition["fact"];
  /** 自動步驟裡，等外面觸發的另外算一種 */
  kind: "review" | "auto" | "trigger";
  step: string;
  stepName: string;
  state: "passed" | "released" | "missing";
  released?: Handled;
  /** 指到的那一步這張卡不走 */
  notRun?: boolean;
  canRelease: boolean;
}
export interface Report {
  /** 沒有的當成跟 key 一樣，只有「開始前要有」會這樣看 */
  ref?: string;
  key: string;
  label?: string;
  value?: string;
  docs?: { docId?: string; ext?: string }[];
  by: PersonRef;
  at: string;
}
export interface CheckState {
  id: string;
  type: "check";
  items: ItemState[];
  onMissing: OnMissing;
  state: "missing" | "passed";
  missing: string[];
  /** 程式比較傳了，但不是要的版本 */
  diffMismatch?: { expected: string; uploaded: string[] };
  reported: Report[];
  canReport: boolean;
}
/** 可以退回的條件都有的 */
export interface BackState {
  back: Back & { baseMax?: number | null };
  backCount: number;
  rejects: (Handled & { round: number | null })[];
}
interface GatedState extends BackState {
  id: string;
  round: number;
  released?: Handled;
  canEscalate: boolean;
}
export type JudgeResult = "pass" | "fail";
export interface JudgeVote {
  result: JudgeResult;
  reason: string;
  by: PersonRef;
  at: string;
  /** 跟 AI 判的不一樣 */
  overrode?: boolean;
}
/** 輪到誰判；lead 是沒有 AI 可判，負責人代勾 */
export type JudgeTurn = "ai" | "human" | "lead" | "self";
/** 叫哪隻 AI 來判；next 是現在該叫的下一隻，還沒叫 */
export interface JudgeCall {
  to: string | null;
  reason: string;
  after: number;
}
export interface JudgeAssignment {
  who?: PersonRef;
  at?: string;
  reason: string;
  previous?: { who: PersonRef; at: string };
  leads?: PersonRef[];
}
/** 檢查項目判到哪：flow-judge.ts 算的部分 */
export interface JudgeView {
  id: string;
  type: "judge";
  text: string;
  mode: JudgeMode;
  state:
    | "waiting"
    | "aiDone"
    | "noJudge"
    | "passed"
    | "failed"
    | "released"
    | "escalated";
  ai?: JudgeVote;
  human?: JudgeVote;
  self?: { by: PersonRef; at: string };
  judges: { ai: PersonRef[]; human: PersonRef[] };
  judgeAssignment?: JudgeAssignment;
  judgeCalls?: {
    participantId: string;
    legacy: boolean;
    seq: number;
    requestId?: string;
  }[];
  judgeNext?: JudgeCall;
  open: boolean;
  turn: JudgeTurn | null;
  canJudge: boolean;
  /** 負責人可以不等，直接判 */
  canManagerJudge: boolean;
}
export interface JudgeState extends GatedState, JudgeView {
  id: string;
  asOverride: boolean;
  /** 做這一步的人，不能判自己做的 */
  doers: string[];
}
export interface ReviewState extends GatedState {
  type: "review";
  state: "passed" | "rejected" | "waiting" | "escalated" | "released";
  note: string;
  canDecide: false;
}
export interface ApproveState extends GatedState, Seats {
  type: "approve";
  state: "passed" | "waiting" | "escalated" | "released";
  who: Who[];
  mode: "all" | "any" | "count";
  count?: number;
  need: number;
  have: number;
  by: Vote[];
  open: boolean;
  /** 人不夠時的提醒 */
  warning?: string;
  canDecide: boolean;
  /** 專案設定不用先問 */
  waived?: boolean;
  note?: string;
}
/** 平台保護的同意，flow-card-approval.ts 算的；eligible 是成員 id */
export interface Protection {
  have: number;
  need: number;
  done: boolean;
  by: Vote[];
  missing: PersonRef[];
  /** 發了請示沒 */
  asked: boolean;
  messageId: string | null;
  shaMismatch?: { asked: string[]; reported: string };
  eligible: string[];
}
/** 平台保護：提交、推主分支、遷移、部署要先有人同意。id 固定是 sys */
export interface ProtectState extends Partial<Seats>, Partial<BackState> {
  id: "sys";
  type: "protect";
  locked: true;
  label: string;
  state: "passed" | "waiting";
  /** 同意的是哪個版本 */
  sha?: string;
  canReportSha?: boolean;
  approval: Protection | null;
  note?: string;
  open?: boolean;
  /** 有人先擋著 */
  held?: Handled | null;
  canDecide?: boolean;
  canUnhold?: boolean;
  canWithdraw?: boolean;
}
export type PassState =
  | GateState
  | CheckState
  | JudgeState
  | ReviewState
  | ApproveState
  | ProtectState;
export type ConditionState = RequireState | PassState;
