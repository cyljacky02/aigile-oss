// 收件匣的一項：等人回答、核准或驗收的事。各功能的資料在這裡換成同一種格式，同一件事只留一項
import { askItems } from "../flow/cards/approval-asks.ts";
import type { Person } from "../api.ts";
import { parseGitAuth } from "./legacy-git-approval.ts";
import type { Message } from "./message-view.ts";
import { parseQuestions } from "./questions.ts";

type Category = "answer" | "approve" | "verify";
interface Given {
  type: string;
  id: string;
  cardIds?: string[];
  stepId?: string;
  project?: string | null;
  category: Category;
  question?: string | null;
  options?: unknown[] | null;
  recipientIds: string[];
  createdAt?: string | null;
}
export function responseItem({
  type,
  id,
  cardIds = [],
  stepId,
  project,
  category,
  question,
  options = [],
  recipientIds,
  createdAt,
}: Given) {
  return {
    id: `${type}:${id}`,
    source: { type, id, cardIds, ...(stepId ? { stepId } : {}) },
    project: project || null,
    category,
    question,
    options,
    recipientIds,
    createdAt,
    status: "pending",
  };
}
export type ResponseItem = ReturnType<typeof responseItem>;

/** 舊式的 commit／push 請示（PG 發的 [需確認]）要由主人核准；不是這種的回 null */
export function legacyApprovalOwner(
  { text }: Pick<Message, "text">,
  author: Pick<Person, "kind" | "role_key" | "owner_id"> | undefined,
) {
  if (author?.kind !== "ai" || author.role_key !== "PG") return null;
  if (!/^\s*\[需確認\]/.test(text)) return null;
  const { commitAsk, pushAsk } = parseGitAuth(text);
  return commitAsk || pushAsk ? author.owner_id : null;
}
/** 第一行，去掉開頭的標籤 */
const headlineOf = (text: string) =>
  text
    .trimStart()
    .split("\n", 1)[0]
    .replace(/^\[[^\]]*\]\s*/, "");

export function messageResponseItem(
  {
    id,
    text,
    project,
    created_at,
  }: Pick<Message, "id" | "text"> &
    Partial<Pick<Message, "project" | "created_at">>,
  recipientIds: string[],
  cardIds?: string[],
  legacyOwner?: string | null,
) {
  const isApproval =
    askItems(text).length > 0 ||
    (!!legacyOwner && recipientIds.includes(legacyOwner));
  return responseItem({
    type: "message",
    id,
    cardIds,
    project,
    category: isApproval ? "approve" : "answer",
    question: headlineOf(text),
    options: isApproval ? [] : parseQuestions(text),
    recipientIds,
    createdAt: created_at,
  });
}

// ---------- 從各功能收集 ----------
interface Who {
  participantId: string;
}
/** 各功能的資料共有的；時間的欄位名稱各自不同，先有的先用 */
interface Source {
  cardId?: string | null;
  title?: string | null;
  project?: string | null;
  createdAt?: string | null;
  at?: string | null;
  updatedAt?: string | null;
  uploadedAt?: string | null;
}
interface Notice {
  messageId: string;
  cardIds?: string[];
  responseItem?: ResponseItem;
  /** 流程的提醒要他做什麼、在哪一步 */
  flowAction?: string;
  flowStep?: string;
}
interface CardFlow {
  stepId?: string;
  stepName?: string;
  kind?: string;
  act?: string;
  item?: string;
  waits?: Who[];
}
export interface Decision {
  question?: string;
  options?: unknown[];
  result?: unknown;
  decider?: Who | null;
}
interface CardRow extends Source {
  cardId: string;
  type: string;
  status: string;
  owner?: Who | null;
  waitFor?: Who | null;
  decision?: Decision | null;
  flow?: CardFlow | null;
}
interface FlowRow extends Source {
  id?: string | null;
  stepId?: string;
  actionId?: string;
  kind?: string;
  /** 受保護的步驟 */
  protected?: boolean;
  questions?: unknown[];
}
interface NamedRow extends Source {
  name: string;
}
export interface SuggestionRow extends Source {
  suggestionId: string;
  why?: string | null;
  card?: { cardId?: string | null; title?: string } | null;
  create?: { title?: string } | null;
}
interface Collected {
  recipientId: string;
  human: boolean;
  notices: Notice[];
  decisions: { responseItem?: ResponseItem }[];
  cards: CardRow[];
  /** `卡號/步驟` → 步驟的題目和選項 */
  steps: Map<string, { decision?: Decision | null }>;
  flow: FlowRow[];
  joins: (NamedRow & { id: string })[];
  projectRequests: (NamedRow & { id: string })[];
  skills: (NamedRow & { skillId: string })[];
  reviews: (Source & { roundId?: string | null; messageId?: string | null })[];
  suggestions: SuggestionRow[];
}
const BY_KIND: Record<string, Category | undefined> = {
  approve: "approve",
  choose: "answer",
  tick: "verify",
  aiJudging: "verify",
};
function stepCategory({ act, kind = "" }: CardFlow) {
  if (act === "review") return "verify";
  return act === "answer" ? "answer" : BY_KIND[kind];
}

export function collectResponseItems({
  recipientId,
  human,
  notices,
  decisions,
  cards,
  steps,
  flow,
  joins,
  skills,
  reviews,
  suggestions,
  projectRequests,
}: Collected) {
  const items = new Map<string, ResponseItem>();
  const isMe = (person: Who | null | undefined) =>
    person?.participantId === recipientId;
  function add(
    type: string,
    id: string | null | undefined,
    category: Category,
    row: Source,
    fields: Pick<Given, "cardIds" | "stepId" | "question" | "options"> = {},
  ) {
    if (!id) return;
    const {
      cardIds = row.cardId ? [row.cardId] : [],
      question = row.title,
      ...rest
    } = fields;
    const item = responseItem({
      type,
      id,
      category,
      cardIds,
      question,
      ...rest,
      project: row.project,
      recipientIds: [recipientId],
      createdAt: row.createdAt || row.at || row.updatedAt || row.uploadedAt,
    });
    items.set(item.id, item);
  }

  for (const { responseItem: item } of [...notices, ...decisions])
    if (item) items.set(item.id, item);

  // ---------- 卡片 ----------
  const asked = new Set(
    flow
      .filter(({ id, cardId, stepId }) => id && cardId && stepId)
      .map(({ cardId, stepId }) => `${cardId}/${stepId}`),
  );
  const inReview = new Set(reviews.map(({ cardId }) => cardId));
  /** 流程的這一步等我 */
  function addStep(card: CardRow, step: CardFlow) {
    const { cardId } = card;
    const { act = "", kind, stepId, stepName } = step;
    const anchor = `${cardId}/${stepId}`;
    // 流程的問題、審查各有自己的清單
    if (["answer", "confirm"].includes(act) && asked.has(anchor)) return;
    if (act === "review" && inReview.has(cardId)) return;
    const category = stepCategory(step);
    if (!category) return;
    const decision = steps.get(anchor)?.decision;
    add("step", `${anchor}/${kind}`, category, card, {
      stepId,
      question: decision?.question || step.item || stepName || card.title,
      options: decision?.options,
    });
    // 同一件事的提醒訊息不用再列
    for (const { messageId, cardIds, flowAction, flowStep } of notices)
      if (
        flowAction === kind &&
        flowStep &&
        flowStep === stepName &&
        cardIds?.includes(cardId)
      )
        items.delete(`message:${messageId}`);
  }
  for (const card of cards) {
    const { cardId, type, status, decision, waitFor, flow: step } = card;
    if (status === "已封存" || type === "人類紀錄") continue;
    const isWaiting = status === "待確認";
    const isDecision = type === "決策";
    const isMyDecision = isMe(decision?.decider) && (!waitFor || isMe(waitFor));
    if (isDecision && isWaiting && !decision?.result && isMyDecision)
      add("decision", cardId, "answer", card, {
        question: decision?.question,
        options: decision?.options,
      });
    const verifier = waitFor?.participantId ? waitFor : card.owner;
    if (human && !step && !isDecision && isWaiting && isMe(verifier))
      add("verification", cardId, "verify", card);
    if (step?.waits?.some(isMe)) addStep(card, step);
  }

  // ---------- 其他 ----------
  for (const row of flow) {
    const { id, cardId, stepId, actionId, kind = "", questions } = row;
    const isApproval = ["restate", "draft"].includes(kind) || row.protected;
    const place = [cardId, stepId, actionId].filter(Boolean).join("/");
    add(
      "workflow-question",
      id || place,
      isApproval ? "approve" : "answer",
      row,
      { stepId, options: questions },
    );
  }
  for (const row of joins)
    add("join", row.id, "approve", row, { question: row.name });
  for (const row of projectRequests)
    add("project-request", row.id, "approve", row, { question: row.name });
  for (const row of skills)
    add("skill", row.skillId, "approve", row, { question: row.name });
  for (const row of reviews) {
    if (row.messageId) items.delete(`message:${row.messageId}`);
    add("review", row.roundId || row.cardId, "verify", row);
  }
  for (const row of suggestions) {
    const { card, create, why } = row;
    add("suggestion", row.suggestionId, "answer", row, {
      cardIds: card?.cardId ? [card.cardId] : [],
      question: create?.title || card?.title || why,
    });
  }
  const timeOf = ({ createdAt }: ResponseItem) => createdAt || "";
  return [...items.values()].sort(
    (a, b) => timeOf(a).localeCompare(timeOf(b)) || a.id.localeCompare(b.id),
  );
}
