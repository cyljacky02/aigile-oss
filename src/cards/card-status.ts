// 換狀態：完成、驗收、重新打開的連動，流程管的卡，一次改很多張
import { Hono, type Context } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Person,
  type ReadJson,
  type RequestScope,
  type Viewer,
} from "../api.ts";
import { readStatus, readStatusReason, type Body } from "./card-fields.ts";
import type { cardLinks } from "./card-links.ts";
import type { cardParents } from "./card-parents.ts";
import { conflict, type CardStore } from "./card-store.ts";
import { DECISION, isClosed, type Card, type CardViews } from "./card-view.ts";

const DONE = "已完成";
const ARCHIVED = "已封存";
const MAX_BATCH = 50;

type Scope = Partial<RequestScope>;
type Parents = ReturnType<typeof cardParents>;
/** 結母卡時人挑的子卡 */
export type CloseSelection = Awaited<ReturnType<Parents["closeSelection"]>>;

/** 換狀態要一起改的欄位和紀錄 */
export function statusChange(card: Card, to: string, me: Person, at: string) {
  const { status: from } = card;
  if (card.type === DECISION && to === DONE)
    throw new ApiError(
      400,
      "USE_DECIDE",
      "決策卡片要由指定決策者用 POST /api/cards/:id/decide 決定，不能直接標為已完成。",
    );
  const sets: Partial<Card> = { status: to };
  const logs = [`狀態 ${from} → ${to}`];
  // 重新打開：完成、驗收、決定都不算了；封存的卡直接改成已完成也要重新驗收
  const leaving = [DONE, ARCHIVED].includes(from) && to !== from;
  if (to === DONE && (!card.done_by || leaving)) {
    Object.assign(sets, { done_by: me.id, done_at: at });
    logs.push("標為已完成");
  }
  if (leaving) {
    Object.assign(sets, { verified_by: null, verified_at: null });
    if (to !== DONE) Object.assign(sets, { done_by: null, done_at: null });
    if (card.verified_by) logs.push("移除已驗證標記");
    if (from === ARCHIVED) logs.push("重新打開");
    if (card.decision_result) {
      Object.assign(sets, {
        decision_result: null,
        decision_by: null,
        decision_at: null,
        decision_note: "",
      });
      logs.push("決定已撤回");
      if (to === "待確認") sets.wait_for_id = card.decider_id;
    }
  }
  // 人標「已完成」就是驗收；AI 完成的要別人驗
  if (to === DONE && me.kind === "human" && (leaving || !card.verified_by)) {
    Object.assign(sets, { verified_by: me.id, verified_at: at });
    logs.push("人類完成即驗收");
  }
  return { sets, logs };
}

interface Deps {
  readJson: ReadJson;
  /** 唯讀、密鑰、卡號：卡片的 API 都先過這關 */
  guard(c: Context<ApiEnv>): Promise<void>;
  nowIso(): string;
  assertWritable(me: Viewer, project: string | null): Promise<void>;
  invalidatePeople(): void;
  isFlowManaged(card: Card): Promise<boolean>;
  /** 人手動改流程卡的狀態；true＝流程處理好了 */
  manualFlowStatus(
    ctx: Scope,
    me: Person,
    card: Card,
    to: string,
    reason: string,
    selection: CloseSelection,
  ): Promise<boolean>;
  /** 重算卡片流程 */
  syncFlow(seq: number, ctx: Scope): Promise<unknown>;
  store: Pick<CardStore, "load" | "save">;
  views: Pick<CardViews, "keyOf">;
  parents: Pick<Parents, "closeSelection" | "closeAttached" | "closedOn">;
  links: Pick<ReturnType<typeof cardLinks>, "touch" | "statusChanged">;
}

export function cardStatus({
  readJson,
  guard,
  nowIso,
  assertWritable,
  invalidatePeople,
  isFlowManaged,
  manualFlowStatus,
  syncFlow,
  store,
  views,
  parents,
  links,
}: Deps) {
  /** 流程管狀態的卡不能手動改；封存和重新打開可以 */
  async function assertManual(card: Card, to: string) {
    if (to === ARCHIVED || card.status === ARCHIVED) return;
    if (await isFlowManaged(card))
      throw new ApiError(
        409,
        "FLOW_STATUS",
        "這張卡的狀態由流程決定，不能手動改；請在流程的步驟上操作",
      );
  }
  /** 結案或重開之後：子卡跟著結案，母卡和在等它的卡跟著變。回傳一起結的子卡 */
  async function after(
    ctx: Scope,
    me: Person,
    card: Card,
    before: string,
    to: string,
    selection?: CloseSelection,
  ) {
    const changed = isClosed({ status: before }) !== isClosed({ status: to });
    const children =
      to === DONE && (changed || selection?.flowOnly)
        ? await parents.closeAttached(me, card, selection)
        : [];
    const settled = [
      ...children.map((child) => ({ child, to: DONE })),
      ...(changed ? [{ child: card, to }] : []),
    ];
    for (const { child, to: status } of settled) {
      if (child.parent_seq) await links.touch([child.parent_seq], nowIso());
      await links.statusChanged(ctx, me, child, status);
    }
    return children.map(views.keyOf);
  }
  /** 只改狀態；回傳一起結案的子卡 */
  async function change(
    ctx: Scope,
    me: Person,
    card: Card,
    to: string,
    reason: string,
    body: Body = {},
  ): Promise<string[]> {
    if (to === card.status) return [];
    const selection =
      to === DONE ? await parents.closeSelection(me, card, body) : {};
    if (me.kind === "ai") assertOwnerAi(me, card);
    else if (await manualFlowStatus(ctx, me, card, to, reason, selection)) {
      invalidatePeople();
      return parents.closedOn(card);
    }
    const at = nowIso();
    const { sets, logs } = statusChange(card, to, me, at);
    if (reason) logs[0] += `，原因：${reason}`;
    await store.save(card, sets, logs, me, at);
    invalidatePeople();
    const children = await after(ctx, me, card, card.status, to, selection);
    await syncFlow(card.seq, ctx);
    return children;
  }

  const routes = new Hono<ApiEnv>().post(
    "/api/cards/batch-status",
    async (c) => {
      await guard(c);
      const me = c.get("me");
      if (me.kind !== "human")
        throw new ApiError(403, "HUMAN_ONLY", "只有人類可以批次改狀態。");
      const body = await readJson(c.req.raw);
      const to = readStatus(body.status);
      const reason = readStatusReason(body);
      if (to === DONE && !reason)
        throw invalid("結案一定要寫原因（statusReason）");
      const list: unknown = body.cards;
      if (!Array.isArray(list) || !list.length || list.length > MAX_BATCH)
        throw invalid("每次請選 1 到 50 張卡。");
      const results = [];
      for (const entry of list as ({
        id?: unknown;
        version?: unknown;
      } | null)[]) {
        const { id, version } = entry || {};
        try {
          if (typeof id !== "string" || !Number.isInteger(version))
            throw invalid("每張卡都要帶卡號和版本。");
          const card = await store.load(id, me);
          await assertWritable(me, card.project);
          if (version !== card.version) throw conflict();
          await change(c.get("ctx"), me, card, to, reason);
          results.push({ id, ok: true });
        } catch (error) {
          results.push({
            id,
            ok: false,
            error: error instanceof ApiError ? error.code : "ERROR",
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return c.json({ results });
    },
  );
  return { routes, assertManual, change, after };
}
export function assertOwnerAi(me: Person, card: Card) {
  if (card.type !== DECISION && card.owner_id !== me.id)
    throw new ApiError(403, "NOT_CARD_OWNER", "只有這張卡的負責 AI 能改狀態。");
}
export type CardStatus = ReturnType<typeof cardStatus>;
