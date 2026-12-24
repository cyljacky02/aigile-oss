// 卡片資料快取的共用型別（看板甲、看板乙、訊息、首頁共用）

export interface ParticipantRef {
  participantId: string;
  name: string;
  memberType?: 'human' | 'ai' | 'system';
  shortCode?: string;
}

export interface CardLinkSummary {
  waiting?: string[];
  blocking?: string[];
  related?: string[];
}

export interface CardLinks {
  blockedBy?: Array<{ cardId: string; status?: string; title?: string }>;
  blocks?: Array<{ cardId: string; status?: string; title?: string }>;
  related?: Array<{ cardId: string; status?: string; title?: string }>;
}

export interface CardDecision {
  question?: string;
  options?: string[];
  recommendation?: string;
  proposer?: ParticipantRef | null;
  decider?: ParticipantRef | null;
  impact?: string;
  afterNext?: string;
  result?: string | null;
  note?: string | null;
  by?: ParticipantRef | null;
  at?: string | null;
  deferred?: boolean;
}

export interface CardStamp {
  by?: ParticipantRef | null;
  at?: string | null;
}

export interface CardFlowSummary {
  column?: string;
  kind?: string;
  stepId?: string;
  stepName?: string;
  act?: string;
  item?: string;
  role?: string;
  reason?: string;
  card?: string;
  launcher?: string;
  round?: number;
  max?: number;
  more?: number;
  items?: Array<{ key?: string; label?: string }>;
  waits?: ParticipantRef[];
  doers?: ParticipantRef[];
  urgent?: { by?: string; reason?: string; flowName?: string } | null;
  pickParent?: boolean;
  parentOptions?: { title?: string; titleIncludes?: string; type?: string; flowId?: string };
  owner?: ParticipantRef | null;
  doneBy?: ParticipantRef | null;
  doneAt?: string | null;
}

export interface Card {
  cardId: string;
  legacyId?: string | null;
  key?: string;
  project: string;
  title: string;
  type: string;
  status: string;
  statusId?: number;
  statusName?: string;
  version: number;
  /** 欄內順序：大的在上面，全專案共用 */
  boardOrder?: number;
  /** 最近一次手動排序的時間；排序不換 version，靠這個分新舊 */
  boardMovedAt?: string;
  owner?: ParticipantRef | null;
  waitFor?: ParticipantRef | null;
  createdBy?: ParticipantRef | null;
  blocker?: string | null;
  reason?: string | null;
  next?: string | null;
  criteria?: string | null;
  priority?: string | null;
  dueDate?: string | null;
  parentId?: string | null;
  parent?: { cardId: string; title?: string } | null;
  claim?: CardStamp | null;
  report?: { messageId: string; at?: string | null } | null;
  staleHint?: { latestMessageAt?: string | null } | null;
  childCount?: number;
  doneChildCount?: number;
  mergedInto?: string | null;
  done?: CardStamp | null;
  verified?: CardStamp | null;
  decision?: CardDecision | null;
  flow?: CardFlowSummary | null;
  links?: CardLinks | null;
  linkSum?: CardLinkSummary | null;
  createdAt?: string;
  updatedAt: string;
  lastActivityAt?: string;
}

export interface CardListCounts {
  open?: number;
  archived?: number;
  boardLimit?: number;
  byColumn?: Record<string, Record<string, number>>;
}

export interface CardListResponse {
  items: Card[];
  hasMore?: boolean;
  nextSince?: string | null;
  counts?: CardListCounts;
}

export interface ArchivedState {
  count: number;
  loaded: number;
  hasMore: boolean;
  fetched: boolean;
}

export interface CardsCacheState {
  /** cardId → Card */
  byId: Record<string, Card>;
  /** 增量同步游標（單調遞增 ISO 時間） */
  since: string | null;
  loaded: boolean;
  lastSync: number;
  boardCap: number;
  openCount: number;
  openHidden: number;
  doneSkipped: boolean;
  /** 專案 → 欄位 → 未載入張數 */
  hidden: Record<string, Record<string, number>>;
  /** 上次計算 hidden 時已計入的卡號 */
  countedIds: string[];
  byColumn: Record<string, Record<string, number>> | null;
  archived: ArchivedState;
}

export interface Suggestion {
  suggestionId: string;
  createdAt?: string;
  kind: 'create' | 'status';
  project: string;
  why?: string;
  expired?: boolean;
  basisMessageId?: string | null;
  from?: ParticipantRef | null;
  card?: { cardId: string; title?: string } | null;
  to?: string;
  waitFor?: ParticipantRef | null;
  create?: {
    type?: string;
    title: string;
    owner?: ParticipantRef | null;
    reason?: string;
    next?: string;
    criteria?: string;
    waitFor?: ParticipantRef | null;
  };
}
