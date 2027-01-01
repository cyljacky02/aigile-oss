// 看板乙（卡片抽屜、建卡、範本、流程步驟、審查與看比較）專用型別
import type { RepoComparison } from '../../shared/ui/compare-links';
import type { Card, CardLinks, ParticipantRef } from '../../shared/cards';

export interface CardLogEntry {
  at: string;
  by?: string | ParticipantRef;
  via?: string;
  text: string;
}

export interface CardNote {
  noteId?: string;
  at: string;
  by?: ParticipantRef;
  text: string;
}

export interface CardHandover {
  from?: ParticipantRef;
  to?: ParticipantRef;
  at?: string;
  progress?: string;
  nextStep?: string;
  changes?: string;
  caution?: string;
}

export interface CardFile {
  fileId: string;
  fileName: string;
  size?: number;
  mime?: string;
  url?: string;
  uploadedAt?: string;
  uploadedBy?: ParticipantRef;
}

export interface CardAttachment {
  docId: string;
  name: string;
  ext: string;
  size: number;
  downloadUrl: string;
  noteId?: string;
  uploader?: ParticipantRef;
  createdAt?: string;
}

export interface ReviewPerson {
  participantId: string;
  name: string;
  kind?: string;
  tool?: string;
  model?: string;
  result?: 'pass' | 'changes' | null;
}

export interface ReviewHistoryEntry {
  ev: 'request' | 'pass' | 'changes' | 'void';
  at: string;
  version: string;
  roundId?: string;
  roundState?: string;
  approvedBeforeVoid?: boolean;
  by?: ReviewPerson;
  comment?: string;
  note?: string;
  branch?: string;
  fetchIssue?: string;
  tests?: Array<{ name: string; passed: boolean }>;
}

export interface CardReview {
  state: 'none' | 'waiting' | 'changes' | 'passed' | 'void';
  roundId?: string;
  version?: string;
  branch?: string;
  compareUrl?: string | null;
  comparisons?: RepoComparison[];
  requestedAt?: string;
  requestedBy?: ReviewPerson;
  reviewers?: ReviewPerson[];
  isCode?: boolean;
  rule: { cards: 'off' | 'code' | 'all'; need: number; differ?: string };
  passed?: { by: ReviewPerson; version: string; at: string; comment?: string };
  changes?: { by: ReviewPerson; version: string; at: string; comment: string };
  voided?: { version: string };
  summary?: {
    files: number;
    added?: number;
    removed?: number;
    repositories?: Array<{ origin?: string; files: number; added?: number; removed?: number }>;
  };
  history?: ReviewHistoryEntry[];
}

export interface ChangeUpload {
  roundId: string;
  version: string;
  files: number;
  added: number;
  removed: number;
  at?: string;
  note?: string;
  summaryOnly?: boolean;
  by?: ParticipantRef;
}

export interface ChangeManifestFile {
  path?: string;
  name?: string;
  origin?: string;
  status?: string;
  added?: number;
  removed?: number;
  patch?: string;
  lines?: string[];
  truncated?: boolean;
  /** 截斷前的總行數 */
  totalLines?: number;
  previousName?: string;
  binary?: boolean;
  repository?: string;
}

export interface ChangeManifest {
  version: string;
  base?: string;
  source?: string;
  upload?: boolean;
  contentAllowed?: boolean;
  contentExpired?: boolean;
  byteLimit?: boolean;
  repositories?: Array<{ origin: string; base?: string; sha: string }>;
  files?: ChangeManifestFile[];
}

export interface FlowConditionItem {
  key: string;
  label?: string;
  ref?: string;
}

export interface FlowReportDocument {
  docId: string;
  name: string;
  ext: string;
}

export interface FlowCondition {
  id: string;
  type: 'check' | 'judge' | 'approval' | 'approve' | 'require' | 'gate' | 'review' | 'protect';
  state: string;
  text?: string;
  mode?: 'ai' | 'human';
  turn?: 'ai' | 'human' | 'lead' | 'self' | null;
  items?: FlowConditionItem[];
  missing?: string[];
  reported?: Array<{
    ref?: string;
    key: string;
    value?: string;
    by?: ParticipantRef;
    at?: string;
    docs?: FlowReportDocument[];
  }>;
  rejects?: Array<{ by?: ParticipantRef; at?: string; reason: string; round?: number }>;
  ai?: { by?: ParticipantRef; result?: 'pass' | 'fail'; reason?: string };
  canReport?: boolean;
  canReportSha?: boolean;
  canDecide?: boolean;
  sha?: string;
  need?: number;
  have?: number;
  by?: Array<ParticipantRef & { at?: string; onBehalf?: string; via?: string }>;
  eligible?: ParticipantRef[];
  pending?: ParticipantRef[];
  choices?: Array<{ ownerId: string }>;
  approval?: {
    have: number;
    need: number;
    done?: boolean;
    by?: Array<ParticipantRef & { at?: string; onBehalf?: string }>;
    missing?: ParticipantRef[];
    asked?: boolean;
    messageId?: string | null;
  } | null;
  held?: { by?: ParticipantRef; at?: string; reason?: string } | null;
  released?: { by?: ParticipantRef; at?: string; reason?: string };
  canJudge?: boolean;
  canManagerJudge?: boolean;
  canEscalate?: boolean;
  canUnhold?: boolean;
  canWithdraw?: boolean;
}

export interface FlowAction {
  id: string;
  type: 'intake' | 'ask' | string;
  state: 'todo' | 'waiting' | 'answered' | 'fix' | 'confirming' | 'done' | 'escalated' | string;
  openId?: string | null;
  canAnswer?: boolean;
  canConfirm?: boolean;
  warning?: string;
  rounds?: Array<{
    id: string;
    kind: 'ask' | 'restate' | 'draft' | string;
    text?: string;
    points?: Array<{ text: string; assumed?: boolean }>;
    fixes?: Array<{ by?: { name?: string }; reason?: string }>;
    confirms?: Array<{ by?: { name?: string } }>;
  }>;
}

export interface FlowStep {
  stepId: string;
  name: string;
  status: 'done' | 'skipped' | 'ready' | 'pending' | 'review' | 'stuck' | 'notRun';
  kind?: string;
  scope?: 'card' | 'batch';
  version?: number;
  dependsOn?: string[];
  reason?: string;
  notRun?: string;
  revision?: number;
  notes?: string;
  completion?: string;
  completionText?: string;
  skipWhen?: string;
  skipText?: string;
  canMark?: boolean;
  canAssign?: boolean;
  doer?: { participantId?: string; memberType?: 'human' | 'ai'; name?: string; how?: string } | string;
  assignee?: { participantId?: string; role?: string; name?: string; names?: string[] } | string;
  assignees?: Array<{ participantId?: string; role?: string; name?: string; names?: string[] }>;
  conditions?: FlowCondition[];
  /** 收件整理、先問問題這類「做法」：草稿、題目都在最後一輪（rounds） */
  actions?: FlowAction[];
  decision?: {
    open?: boolean;
    chosen?: string;
    question?: string;
    options?: Array<{ id?: string; label: string; target?: string }>;
    canChoose?: boolean;
    who?: Array<{ participantId?: string; memberType?: 'human' | 'ai'; name?: string }>;
  };
  review?: {
    state: string;
    passes: number;
    need: number;
    who?: string;
    roles?: string[];
    needHuman?: boolean;
    skipWhen?: string;
    reviewers?: ReviewPerson[];
    sentBack?: { by: string; comment: string };
  };
  builtin?: {
    state: string;
    target?: string;
    targetFrom?: string;
    targetStep?: string;
    uploaded?: {
      roundId: string;
      version: string;
      repositories: number;
      files: number;
      added: number;
      removed: number;
      by?: ParticipantRef;
      at?: string;
    };
  };
  by?: ParticipantRef;
  at?: string;
  sha?: string;
  phase?: string;
}

export interface CardWorkflow {
  flowId?: string;
  flowName?: string;
  revision?: number;
  manual?: boolean;
  canAttach?: boolean;
  steps: FlowStep[];
  removed?: Array<{ stepId?: string; name: string; status: string; reason?: string }>;
  /** 上一階段／下一階段（舊資料的階段連結）與上游改版 */
  stage?: {
    from?: { cardId: string; title?: string; status?: string; flowName?: string };
    to?: {
      cardId: string;
      title?: string;
      status?: string;
      claimed?: boolean;
      joined?: boolean;
      canRevise?: boolean;
      revision?: { n: number; kind: string; note: string; canRejudge?: boolean };
    };
    revision?: {
      cardId: string;
      n: number;
      kind: string;
      note: string;
      at?: string;
      by?: string;
      pending: boolean;
      canChoose?: boolean;
    };
  };
  next?: Array<{
    stepId: string;
    name: string;
    assignee?: { role?: string; name?: string; names?: string[] };
    needsApproval?: boolean;
    approval?: { have: number; need: number; done?: boolean; missing?: ParticipantRef[] };
    instruction?: string;
  }>;
  flowV2?: {
    revision?: number;
    currentRevision?: number;
    newer?: boolean;
    canSwitch?: boolean;
    canIntervene?: boolean;
    upgradedFromCollection?: boolean;
    paused?: { by?: ParticipantRef; at?: string; reason?: string } | null;
    closedByHand?: { result?: string; by?: ParticipantRef; at?: string; reason?: string } | null;
    size?: {
      size: 'major' | 'minor';
      touchesDb?: boolean;
      set?: boolean;
      basis?: string;
      by?: { name: string };
      at?: string;
    };
    jumpSteps?: Array<{
      id: string;
      name: string;
      otherBranch?: boolean;
      action?: string;
      kind?: string;
      auto?: boolean;
      decision?: unknown;
    }>;
    state?: {
      kind?: string;
      stepId?: string;
      owner?: ParticipantRef;
      waits?: ParticipantRef[];
      pickParent?: boolean;
      parentOptions?: { title?: string; titleIncludes?: string; type?: string; flowId?: string };
    };
  };
}

export interface ReleaseCardRef {
  cardId: string;
  title: string;
  status: string;
}

export interface CardDetail extends Card {
  isRelease?: boolean;
  release?: ReleaseCardRef | null;
  releaseContents?: {
    total: number;
    completed: number;
    cards: Array<ReleaseCardRef & { parent: ReleaseCardRef | null }>;
  } | null;
  links?: CardLinks;
  log?: CardLogEntry[];
  notes?: CardNote[];
  handover?: CardHandover | null;
  files?: CardFile[];
  attachments?: CardAttachment[];
  messageIds?: string[];
  report?: { messageId: string; at?: string; by?: ParticipantRef } | null;
  mergedFrom?: string[];
  staleHint?: { lastUpdatedAt: string; latestMessageAt: string; latestMessageId?: string };
  review?: CardReview | null;
  changeUploads?: ChangeUpload[];
  children?: Array<{
    cardId: string;
    title: string;
    status: string;
    owner?: ParticipantRef | null;
    childCount?: number;
    doneChildCount?: number;
    parentId?: string;
  }>;
  descendants?: Array<{ cardId: string; title?: string; status?: string }>;
  workflow?: CardWorkflow | null;
}

export interface CardTemplate {
  id: string;
  name: string;
  type?: string;
  titlePrefix?: string;
  reason?: string;
  criteria?: string;
  builtin?: boolean;
  enabled?: boolean;
  usedCount?: number;
  createdByName?: string;
  updatedAt?: string;
}

export interface TemplateCheckFailure {
  field: 'title' | 'reason' | 'criteria';
  section: string;
  why: string;
}

export interface ProjectWorkflowSummary {
  revision: number;
  mode?: string;
  flowV2?: boolean;
  typeDefaults?: Record<string, string | null>;
  flows?: Array<{
    id: string;
    name: string;
    isDefault?: boolean;
    cardTypes?: string[];
    steps?: Array<{ id: string; name: string; version?: number }>;
  }>;
}

export interface ReviewSettingsResponse {
  settings: { diffUpload?: boolean };
  declaration?: string;
  github?: { url: string; branch: string } | null;
  eligible: Array<{
    participantId: string;
    name: string;
    memberType?: string;
    roleKey?: string;
    load: number;
  }>;
}
