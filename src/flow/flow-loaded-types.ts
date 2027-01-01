// 讀好的一張卡（flow-card-load.ts）裡面有什麼，和讀它的模組共用的相依項目
import type { People, Person, RequestScope } from "../api.ts";
import type {
  approvals,
  card_flows,
  card_reviews,
  messages,
  review_change_sets,
} from "../db/schema.ts";
import type {
  CardSize,
  CardStep,
  PersonRef,
  StepEvent,
  StepMark,
} from "./flow-card-types.ts";
import type { Flow, FlowDefinition } from "./flow-types.ts";
import type { Waiver } from "./settings/project-approval-rules.ts";
import type { releaseBatches } from "./cards/release-batches.ts";
import type { Repo } from "../reviews/review-rules.ts";
import type { reviews } from "../reviews/reviews.ts";

/** 排程和背景重算沒有請求，是空的 */
export type Scope = Partial<RequestScope> & {
  /** 平台自己重算，不是這個人做的 */
  system?: true;
};
/** core.ts 給的：誰在專案裡、什麼角色、能不能管 */
export interface CardPeople {
  peopleMap(ctx: Scope): Promise<People>;
  projectsOf(person: Person): string[];
  /** 他在這個專案是不是唯讀 */
  roIn(person: Person, project: string): boolean;
  roleNamesIn(person: Person, project: string): string[];
  /** 管理員或專案負責人 */
  isManager(ctx: Scope, me: Person, project: string): Promise<boolean>;
}
export type ReleaseBatches = ReturnType<typeof releaseBatches>;
export type CardReview = Awaited<
  ReturnType<ReturnType<typeof reviews>["reviewOf"]>
>;
type Exceptions = Awaited<ReturnType<ReleaseBatches["except"]>>;
export type Lock = typeof card_flows.$inferSelect;

/** 流程條件裡的「專案負責人」「提出的人」現在是誰 */
export interface Leaders {
  leads: string[];
  /** 不在專案就是 null，改找負責人 */
  requester: string | null;
}
export interface SavedSize extends CardSize {
  /** 有人設過 */
  set: boolean;
  by?: string;
  at?: string;
  /** 因為哪張子卡才算有動資料庫 */
  basis?: string;
}
export interface NewerFlow {
  from: number;
  to: number;
  /** 專案已經拿掉這條流程 */
  gone?: true;
}
/** 新版流程才有的 */
export interface LockedFlow {
  lock: Lock;
  /** 這次才鎖版 */
  fresh: boolean;
  newer: NewerFlow | null;
  upgradedFromCollection?: true;
  events: StepEvent[];
  size: SavedSize;
}
export type SavedApproval = Pick<
  typeof approvals.$inferSelect,
  "message_id" | "action" | "repo" | "target" | "participant_id" | "at"
>;
export type SavedAsk = Pick<
  typeof messages.$inferSelect,
  "id" | "text" | "author_id" | "created_at" | "seq"
>;
interface Settings {
  definition: FlowDefinition;
  exceptions: Exceptions;
}
/** 沒走流程。manual：人選了不走 */
export interface NoFlow extends Settings {
  flow: null;
  manual?: true;
  v2?: undefined;
}
export interface LoadedFlow extends Settings {
  flow: Flow;
  manual?: undefined;
  people: People;
  marks: StepMark[];
  recs: SavedApproval[];
  /** 這張卡的請示，新的在前 */
  asks: SavedAsk[];
  repos: Repo[];
  review: CardReview;
  sets: Pick<
    typeof review_change_sets.$inferSelect,
    "round_id" | "version" | "manifest"
  >[];
  /** 送審紀錄，新的在前 */
  requests: Pick<
    typeof card_reviews.$inferSelect,
    "message_id" | "version" | "actor_id" | "at"
  >[];
  batches: Awaited<ReturnType<ReleaseBatches["batchRows"]>>;
  v2: LockedFlow | null;
  v2who: Leaders | null;
  /** 專案設成不用先問的動作 */
  waivers: Map<string, Waiver> | null;
  /** flow-outside.ts 補的：最近的通知和自動步驟 */
  notices?: object[];
}
/** 走新版流程的卡 */
export type LoadedNewFlow = LoadedFlow & { v2: LockedFlow; v2who: Leaders };
export const isNewFlow = (
  loaded: LoadedFlow | NoFlow,
): loaded is LoadedNewFlow => !!loaded.v2;

/** 卡片內容的 workflow（flow-card-view.ts） */
export interface WorkflowView {
  flowId?: string | null;
  /** 沒走流程的沒有 */
  steps?: CardStep[];
  flowText?: string;
  flowV2?: {
    state?: {
      stepId?: string;
      owner?: PersonRef | null;
      waits?: PersonRef[];
      pickParent?: boolean;
    };
  };
}
export interface WorkflowOptions {
  /** 只算到步驟，不組給畫面的其他欄位 */
  stepsOnly?: boolean;
}
