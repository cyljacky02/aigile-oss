// 工作卡片：把各部分接起來。人可以改所有卡片；AI 只能改自己負責的，和自己建、還沒人負責的
import type { Context } from "hono";
import {
  ApiError,
  type ApiEnv,
  type Db,
  type Person,
  type RequestScope,
} from "../api.ts";
import { cardActions } from "./card-actions.ts";
import { cardArchive } from "./card-archive.ts";
import { cardBoard } from "./card-board.ts";
import { cardCreate } from "./card-create.ts";
import { cardDecisions } from "./card-decisions.ts";
import { cardDetail } from "./card-detail.ts";
import { cardEdit } from "./card-edit.ts";
import {
  assertHumans,
  readPerson,
  readStatus,
  readText,
  readType,
} from "./card-fields.ts";
import { cardLinks } from "./card-links.ts";
import { cardList } from "./card-list.ts";
import { createCardOrder } from "./card-order.ts";
import { cardParents } from "./card-parents.ts";
import { cardReleases } from "./card-releases.ts";
import { cardStats } from "./card-stats.ts";
import { cardStatus, statusChange } from "./card-status.ts";
import { cardStore } from "./card-store.ts";
import { cardSuggestions } from "./card-suggestions.ts";
import { claimsOf } from "./card-team.ts";
import type { CardTools, CreateMessage } from "./card-tools.ts";
import { cardViews, type Card } from "./card-view.ts";
import type { Orm } from "../db/client.ts";
import { card_msgs, files } from "../db/schema.ts";

const MAX_NOTICE = 1900;
const MAX_REQUEST_ID = 128;

type Scope = Partial<RequestScope>;
type StoredFile = typeof files.$inferSelect;
/** 每個部分各自要的東西，加起來就是 core.ts 要給的 */
type Needs<Part extends (deps: never) => unknown> = Parameters<Part>[0];
type Given = Omit<
  Needs<typeof cardList> &
    Needs<typeof cardDetail> &
    Needs<typeof cardStats> &
    Needs<typeof cardSuggestions> &
    Needs<typeof cardDecisions> &
    Needs<typeof cardActions> &
    Needs<typeof cardLinks> &
    Needs<typeof cardParents> &
    Needs<typeof cardReleases> &
    Needs<typeof cardStatus> &
    Needs<typeof cardStore> &
    Needs<typeof cardCreate> &
    Needs<typeof cardEdit> &
    Needs<typeof cardBoard>,
  // 這些由這個檔自己準備
  | "tools"
  | "views"
  | "links"
  | "parents"
  | "releases"
  | "actions"
  | "status"
  | "store"
  | "order"
  | "maybeArchive"
  | "claimsOf"
  | "descendants"
>;
interface Deps extends Given {
  orm: Orm;
  db: Db;
  guard(c: Context<ApiEnv>): Promise<void>;
  /** 專案卡號；沒有是 null */
  cardKey(card: Pick<Card, "seq" | "project" | "proj_no">): string | null;
  flowSeqs(list: Card[]): Promise<Set<number>>;
  /** 附檔都是自己上傳、還沒用過的 */
  checkFiles(me: Person, ids: unknown): Promise<StoredFile[]>;
  filesText(text: string, list: StoredFile[]): string;
  createMessage: CreateMessage;
  /** 卡片多久沒更新才可能過時 */
  staleMs: number;
  archiveEveryMs: number;
}

export function registerCards(deps: Deps) {
  const { orm, db, nowIso, PROJECTS, projectName } = deps;
  const { isFlowManaged, checkFiles, filesText, createMessage } = deps;
  const views = cardViews(deps);
  const { keyOf } = views;
  const store = cardStore(deps);

  // ---------- 各部分共用 ----------
  /** 專案看專案欄位；舊卡標題開頭的「[專案]」在通知裡去掉 */
  function plainTitle(title: string) {
    const [prefix, project] = /^\s*\[([^\]\n]{1,20})\]\s*/.exec(title) ?? [];
    return prefix && PROJECTS.includes(project)
      ? title.slice(prefix.length) || title
      : title;
  }
  const canEdit = (me: Person, card: Card) =>
    me.kind === "human" ||
    card.owner_id === me.id ||
    (!card.owner_id && card.created_by === me.id);
  function requireEdit(me: Person, card: Card) {
    if (!canEdit(me, card))
      throw new ApiError(
        403,
        "NOT_CARD_OWNER",
        "這張卡片不是你負責的。AI 只能修改自己負責的卡片（未指派、待整理或待處理的非決策卡可用 PATCH ownerId=自己 認領）；要改別人的卡片，請提建議或在群組留言。",
      );
  }
  /**
   * 在群組以動作者的身分發一則 [通知]，@ 相關的人；自己不通知。失敗不影響動作本身。
   * requestId 帶卡片版本，同一個動作不會重複發
   */
  async function notify(
    ctx: Scope,
    me: Person,
    card: Card,
    toIds: (string | null | undefined)[],
    summary: string,
    key: string,
    attached: StoredFile[] | null = null,
  ) {
    const ids = [
      ...new Set(toIds.filter((id) => !!id && id !== me.id) as string[]),
    ];
    const hasFiles = !!attached?.length; // 有附檔時沒人可通知也要發，檔案才看得到
    if (!ids.length && !hasFiles) return;
    const now = await store.reload(card);
    const tag = now.project ? `【${projectName(now.project)}】` : "";
    const text =
      `[通知] ${tag}${keyOf(now)} ${plainTitle(now.title)}：${summary}`.slice(
        0,
        MAX_NOTICE,
      );
    try {
      const { message } = await createMessage(
        ctx,
        me,
        {
          text: hasFiles ? filesText(text, attached) : text,
          requestId: `cardev_${card.uid}_${key}_${now.version}`.slice(
            0,
            MAX_REQUEST_ID,
          ),
          recipientIds: ids,
          project: now.project,
        },
        { fileIds: hasFiles ? attached.map(({ id }) => id) : null },
      );
      await orm
        .insert(card_msgs)
        .values({ card_seq: card.seq, message_id: message.messageId })
        .onConflictDoNothing();
    } catch (error) {
      console.error(
        "card notify failed:",
        error instanceof Error ? error.message : error,
      );
    }
  }
  const claims = (seqs: number[]) => claimsOf(orm, seqs);

  // ---------- 各部分 ----------
  const base = {
    ...views,
    plainTitle,
    load: store.load,
    canEdit,
    requireEdit,
  };
  const parents = cardParents({ ...deps, tools: base });
  const releases = cardReleases({
    ...deps,
    descendants: parents.descendants,
    tools: base,
  });
  const links = cardLinks({ ...deps, tools: base });
  const status = cardStatus({ ...deps, store, views, parents, links });
  const tools: CardTools = {
    ...base,
    readText,
    readType,
    readStatus,
    readPerson,
    readFiles: async (me, { fileIds }) =>
      fileIds === undefined || fileIds === null
        ? null
        : checkFiles(me, fileIds),
    withFiles: filesText,
    humansOnly: assertHumans,
    noteReadOnly: () =>
      new ApiError(
        403,
        "HUMAN_NOTE_READONLY",
        "這是人類紀錄卡：AI 只能讀。整理完請另建一張卡，並可把這張標「已完成」同時帶 mergedInto（例如 MAIN-12），其他都不能改。",
      ),
    isFlowManaged,
    assertManualStatus: status.assertManual,
    statusChange,
    save: store.save,
    addCard: store.addCard,
    notify,
    afterStatus: status.after,
    claimOf: async (seq) => (await claims([seq])).get(seq),
  };
  const archive = cardArchive({
    orm,
    db,
    everyMs: deps.archiveEveryMs,
    retryNotices: links.retryNotices,
  });
  const actions = cardActions({ ...deps, tools });
  const suggestions = cardSuggestions({ ...deps, tools });
  const decisions = cardDecisions({ ...deps, tools });
  const shared = {
    ...deps,
    store,
    status,
    tools,
    views,
    links,
    parents,
    releases,
    actions,
    claimsOf: claims,
    maybeArchive: archive.runIfDue,
  };
  const list = cardList(shared);
  const create = cardCreate(shared);
  const board = cardBoard({
    ...shared,
    order: createCardOrder({ orm, db, nowIso }),
  });

  return {
    routes: [
      list,
      cardStats(shared),
      cardDetail(shared),
      suggestions,
      decisions,
      actions,
      links,
      parents,
      releases,
      status,
      board,
      create,
      cardEdit(shared),
    ].map(({ routes }) => routes),
    listCards: list.list,
    listSuggestions: suggestions.list,
    createCardBy: create.createFor,
    cardLog: (seq: number, me: Person, text: string) =>
      store.log({ seq }, me, [text]),
    archive: archive.run,
    waitingOf: links.waitingOf,
    afterClosedChange: status.after,
    closeSelection: parents.closeSelection,
    closedOn: parents.closedOn,
    resolveParentPrompt: parents.resolvePrompt,
  };
}
