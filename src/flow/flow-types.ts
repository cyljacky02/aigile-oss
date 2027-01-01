// 流程設定的型別：專案存的流程、流程裡的每一步、每一步的條件。卡片鎖的流程快照（card_flows.snapshot）也是這個格式。
// 走到哪、條件過了沒，是每張卡自己的，見 flow-card-types.ts
import type { People, Person, RequestScope } from "../api.ts";

// ---------- 指到誰 ----------
/** 指名一個人（或 AI），或一個角色 */
export interface Owner {
  kind: "person" | "role";
  id: string;
}
/** 條件裡還可以寫「專案負責人」「提出的人」，這兩種沒有 id */
export type Who = Owner | { kind: "lead" | "requester"; id?: undefined };

// ---------- 條件 ----------
export type ItemKey =
  "sha" | "diff" | "tests" | "req" | "spec" | "link" | "written" | "image";
/** 要交的一樣東西。written 是自己取名的，一定有 label */
export interface HandInItem {
  key: ItemKey;
  label?: string;
  /** 只有 image 有：至少幾張 */
  minImages?: number;
}
/** 沒交齊時：擋住、退回、找負責人 */
export type OnMissing = "block" | "back" | "owner";
/** 不同意就退回。to：prev 是前一步，不然是步驟 id；max：null 是不限次數 */
export interface Back {
  to: string;
  max: number | null;
  escalate?: Who;
}
/** 開始前要有 */
export interface RequireCondition {
  id: string;
  type: "require";
  items: HandInItem[];
  onMissing: OnMissing;
}
/** 要先符合：另一步審查通過，或自動做完 */
export interface GateCondition {
  id: string;
  type: "gate";
  fact: "review" | "auto";
  step: string;
}
/** 要交 */
export interface CheckCondition {
  id: string;
  type: "check";
  items: HandInItem[];
  onMissing: OnMissing;
}
export type JudgeMode = "human" | "ai" | "aiThenHuman" | "self";
/** 檢查項目由誰判；ai 沒寫就是專案裡的 AI */
export interface JudgeRule {
  mode: JudgeMode;
  ai?: Who[];
  human?: Who[];
}
/** 檢查項目 */
export interface JudgeCondition {
  id: string;
  type: "judge";
  text: string;
  judge: JudgeRule;
}
/** 要審查；誰審、幾位在步驟的 review */
export interface ReviewCondition {
  id: string;
  type: "review";
  back?: Back;
}
/** 要人同意 */
export interface ApproveCondition {
  id: string;
  type: "approve";
  who: Who[];
  mode: "all" | "any" | "count";
  count?: number;
  back?: Back;
}
export type PassCondition =
  | GateCondition
  | CheckCondition
  | JudgeCondition
  | ReviewCondition
  | ApproveCondition;
/** 沒動就提醒。hours 和 after 只會有一個 */
export interface Timeout {
  hours?: number;
  after?: "4h" | "12h" | "1d" | "3d";
  notify?: Who;
  then?: { hours: number; who: Who };
}
export interface Conditions {
  /** 開始前要有的 */
  before: RequireCondition[];
  /** 做完要過的，順序固定：gate → check → judge → review → approve */
  pass: PassCondition[];
  /** 整步共用一個退回，次數也共用；沒有就看每個條件自己的 */
  back?: Back;
  trouble?: { timeout: Timeout };
}

// ---------- 步驟 ----------
export type StepAction =
  | "develop"
  | "commit"
  | "pushBranch"
  | "ux"
  | "integrate"
  | "pushMain"
  | "migrate"
  | "deploy"
  | "close"
  | "custom";
/** 哪種卡才走這一步：每張、大改、小改、動資料庫 */
export type When = "always" | "major" | "minor" | "db";
/** card：每張卡各做；batch：整批一起做 */
export type StepScope = "card" | "batch";
/** 這一步動手前要不要人同意 */
export interface StepApproval {
  required: boolean;
  count: number;
  allowAuthor: boolean;
  /** 空的是任何人類成員 */
  eligibleIds: string[];
}
/** 做完要不要審查 */
export interface StepReview {
  skipWhen: "never" | "notCode" | "noUiChanges" | "noDbChanges";
  who: "any" | "ai" | "human" | "roles" | "members";
  roles?: string[];
  members?: string[];
  need: number;
  needHuman: boolean;
  differ: "any" | "model" | "vendor";
}
export type StepCompletion =
  | "manual"
  | "reviewPassed"
  | "acceptancePassed"
  | "testsPassed"
  | "shaReported"
  | "releaseVerified"
  | "diffUploaded"
  | "written";
/** 收件整理：AI 整理成需求，人確認後鎖版 */
export interface IntakeAction {
  id: string;
  type: "intake";
  confirm: Who[];
}
/** 先問問題 */
export interface AskAction {
  id: string;
  type: "ask";
  who: Who[];
  mode: "any" | "all";
  /** null 是不限 */
  maxRounds?: number | null;
  /** 答完要不要整理重點給人確認 */
  restate: boolean;
  confirm?: Who[];
  noAnswer: "wait" | "escalate" | "assume";
}
export type StepTodo = IntakeAction | AskAction;
/** 指定的技能；version：null 是跟著最新版 */
export interface SkillRef {
  name: string;
  version: number | null;
}
/** 打字版的一行。refs：挑人時記下的，之後改名也認得 */
export interface TextLine {
  id: string;
  text: string;
  refs?: LineRef[];
  /** 不管寫什麼都當成檢查項目 */
  as?: "check";
  judge?: JudgeRule;
}
export type LineRef = Who & { label: string };
export interface StepText {
  v: 1;
  lines: TextLine[];
}
/** 卡片事件要通知誰 */
export interface Hook {
  id: string;
  ev: "start" | "done" | "back" | "stuck";
  to: Who | { kind: "group" } | { kind: "conn"; id: string };
}

interface AutoBase {
  retry: number;
  timeoutMin: number;
  /** 失敗時找誰 */
  fail: Who;
}
/** 平台自動做：呼叫外面的 API、在電腦上跑腳本、等外面觸發 */
export type AutoStep =
  | (AutoBase & { type: "api"; conn: string; reply: "status" | "callback" })
  | (AutoBase & { type: "script"; script: string })
  | (AutoBase & { type: "trigger" });

// ---------- 決策點 ----------
export interface DecisionOption {
  id: string;
  label: string;
  /** 選了整張卡就結束 */
  end: boolean;
}
/** 規則看什麼：卡片類型、負責人角色、附件、某一步交了沒、前面選了什麼 */
export type RuleTest =
  | { field: "cardType" | "ownerRole"; op: RuleOperator; value: string }
  | { field: "attachments"; op: RuleOperator; kind: "any" | "image" }
  | {
      field: "stepHandin";
      op: RuleOperator;
      stepId: string;
      itemKey: ItemKey;
    }
  | { field: "prevDecision"; op: RuleOperator; stepId: string; value: string };
export type RuleOperator = "is" | "isNot" | "has" | "hasNone";
export interface DecisionRule {
  id: string;
  when: RuleTest;
  optionId: string;
}
export type RuleFallback =
  { kind: "human" } | { kind: "option"; optionId: string };
/** suggest、ai、rules 最多一種；都沒有就是人自己選 */
export interface Decision {
  who: Who[];
  /** 先由這個 AI 建議 */
  suggest?: Owner;
  /** 這個 AI 直接選，等不到才找 who */
  ai?: { who: Owner; waitMin: number };
  rules?: { items: DecisionRule[]; fallback: RuleFallback };
  options: DecisionOption[];
}

interface StepBase {
  id: string;
  name: string;
  action: StepAction;
  scope: StepScope;
  /** 前面要先做完的步驟 */
  dependsOn: string[];
  /** 有好幾位時是第一位，全部在 assignees；用 ownersOf 讀 */
  assignee: Owner;
  assignees?: Owner[];
  completion: StepCompletion;
  completionText?: string;
  skipWhen: "never" | "noUiChanges" | "noDbChanges" | "written";
  skipText?: string;
  notes?: string;
  approval: StepApproval;
  review?: StepReview;
  /** 只有 ux 有：幾位驗收、其中至少幾位人類 */
  pass?: { count: number; minHumans: number; eligibleIds: string[] };
}
/** 舊格式：沒有條件 */
export interface OldStep extends StepBase {
  version?: undefined;
}
/** 新格式（version 2） */
export interface NewStep extends StepBase {
  version: 2;
  when: When;
  conditions: Conditions;
  actions?: StepTodo[];
  skills?: SkillRef[];
  text?: StepText;
  /** 接在決策點後面：決策點 id → 選了哪幾個答案會走到這裡 */
  via?: Record<string, string[]>;
  kind?: "decision";
  decision?: Decision;
  auto?: AutoStep;
  hooks?: Hook[];
}
export interface DecisionStep extends NewStep {
  kind: "decision";
  decision: Decision;
}
export type Step = OldStep | NewStep;

// ---------- 流程、版本 ----------
/** 流程走完，請人選母卡時用的 */
export interface AfterFlow {
  title?: string;
  titleIncludes?: string;
  type?: "工作" | "阻塞";
  flowId?: string;
}
export interface Flow {
  id: string;
  name: string;
  /** 緊急時走的 */
  emergency: boolean;
  /** 沒有指定的卡片類型走這條 */
  isDefault: boolean;
  cardTypes: string[];
  steps: Step[];
  after?: AfterFlow;
  /** 負責人以外，能改這條的人 */
  editors?: string[];
}
export interface FlowRepository {
  url: string;
  canPushBranch: boolean;
  diffSource: "git" | "local" | "none";
  allowContent: boolean;
  visibility: "lines" | "summary" | "local";
}
/** 可以存的內容 */
export interface FlowSettings {
  /** auto：不走流程，AI 自己判斷 */
  mode: "auto" | "configured";
  flows: Flow[];
  repositories: FlowRepository[];
  /** 卡片類型 → 流程；null 是刻意不走。沒列的看流程的 cardTypes、isDefault */
  typeDefaults?: Record<string, string | null>;
}
/** 專案的流程，存一次加一版 */
export interface FlowDefinition extends FlowSettings {
  project: string;
  /** 還沒存過是 0 */
  revision: number;
  /** 舊的審查設定已經換成步驟的 review */
  reviewUpgraded?: boolean;
}
/** app_settings 的 workflow:<專案> */
export interface StoredFlows {
  definition: FlowDefinition;
  /** 拿掉的步驟（流程/步驟），代號不能再用 */
  retired?: string[];
  /** 每次存都不同，用來確認存的是不是自己這一份 */
  changeId: string;
}

/** 存檔和讀舊資料共用的檢查：不成立就丟出這個訊息 */
export type Check = (condition: unknown, message: string) => asserts condition;

// ---------- 流程模組共用的相依項目 ----------
/** core.ts 給的：誰在專案裡、什麼角色、能不能改 */
export interface FlowPeople {
  peopleMap(ctx: RequestScope): Promise<People>;
  projectsOf(person: Person): string[];
  /** 他在這個專案是不是唯讀 */
  roIn(person: Person, project: string): boolean;
  /** 他在這個專案的角色 */
  roleNamesIn(person: Person, project: string): string[];
  /** 管理員或專案負責人 */
  isManager(ctx: RequestScope, me: Person, project: string): Promise<boolean>;
}
