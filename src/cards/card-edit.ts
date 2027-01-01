// 改卡片：欄位、負責人、等誰、類型、專案、決策內容；狀態交給 card-status.ts
import { Hono, type Context } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type People,
  type Person,
  type ReadJson,
  type RequestScope,
  type Viewer,
} from "../api.ts";
import {
  assertHumans,
  labelOf,
  readDecider,
  readOptions,
  readPerson,
  readStatus,
  readStatusReason,
  readText,
  readType,
  sameProjectRule,
  type Body,
} from "./card-fields.ts";
import type { cardParents } from "./card-parents.ts";
import { versionTitle, type cardReleases } from "./card-releases.ts";
import { assertOwnerAi, statusChange, type CardStatus } from "./card-status.ts";
import { conflict, type CardStore } from "./card-store.ts";
import type { CardTools } from "./card-tools.ts";
import { DECISION, NOTE, type Card, type CardViews } from "./card-view.ts";
import { typoWarnings } from "../messages/post-format.ts";

const TEXTS = ["title", "reason", "next", "blocker", "criteria"] as const;
const DECISION_TEXTS = [
  ["question", "question"],
  ["recommendation", "recommendation"],
  ["impact", "impact"],
  ["afterNext", "after_next"],
] as const;
/** 只改狀態時可以帶的欄位 */
const STATUS_FIELDS = [
  "status",
  "statusReason",
  "version",
  "closeChildren",
  "detachUnchecked",
];
const CLAIMABLE = ["待整理", "待處理"];

type Scope = Partial<RequestScope>;
/** 一次修改：原本的卡、送來的內容、要寫的欄位和紀錄 */
interface Edit {
  me: Viewer;
  card: Card;
  body: Body;
  people: People;
  /** AI 正在認領沒人負責的卡 */
  claiming: boolean;
  sets: Partial<Card>;
  logs: string[];
}
interface Deps {
  readJson: ReadJson;
  /** 唯讀、密鑰、卡號：卡片的 API 都先過這關 */
  guard(c: Context<ApiEnv>): Promise<void>;
  nowIso(): string;
  peopleMap(ctx: Scope): Promise<People>;
  PROJECTS: string[];
  projectsOf(person: Person): string[];
  invalidatePeople(): void;
  isFlowManaged(card: Card): Promise<boolean>;
  /** 重算卡片流程；by：誰的動作 */
  syncFlow(
    seq: number,
    ctx: Scope,
    known?: null,
    by?: Person,
  ): Promise<unknown>;
  store: CardStore;
  status: Pick<CardStatus, "assertManual" | "change" | "after">;
  views: Pick<CardViews, "keyOf" | "view">;
  parents: Pick<
    ReturnType<typeof cardParents>,
    "accepted" | "move" | "rejectProjectMove" | "resolvePrompt"
  >;
  releases: Pick<ReturnType<typeof cardReleases>, "assertCanMove">;
  tools: Pick<CardTools, "requireEdit" | "noteReadOnly" | "notify">;
}

export function cardEdit({
  readJson,
  guard,
  nowIso,
  peopleMap,
  PROJECTS,
  projectsOf,
  invalidatePeople,
  isFlowManaged,
  syncFlow,
  store,
  status,
  views,
  parents,
  releases,
  tools,
}: Deps) {
  const assertSameProject = sameProjectRule(projectsOf);

  // ---------- 單獨送出的 ----------
  /** 換母卡，不能跟別的欄位一起送 */
  async function moveParent(ctx: Scope, me: Viewer, card: Card, body: Body) {
    if (Object.keys(body).some((key) => !["parent", "version"].includes(key)))
      throw invalid("請單獨送出子母卡關係變更");
    const family = await parents.move(me, card, body.parent, body.version);
    if (family.parent) {
      await syncFlow(card.seq, ctx, null, me);
      await parents.resolvePrompt(card);
    }
    return {
      ...views.view(await store.reload(card), await peopleMap(ctx)),
      ...family,
    };
  }
  /** AI 對人類紀錄唯一能做的：整理完標「已完成」，並註明整理到哪張卡 */
  async function mergeNote(ctx: Scope, me: Viewer, card: Card, body: Body) {
    const { status: to, mergedInto } = body;
    const isOnlyThis = Object.keys(body).every((key) =>
      ["status", "mergedInto", "version"].includes(key),
    );
    if (to !== "已完成" || !mergedInto || !isOnlyThis)
      throw tools.noteReadOnly();
    const target = await store.load(String(mergedInto), me).catch(() => {
      throw invalid("mergedInto 要是看得到的卡號，例如 MAIN-12");
    });
    if (target.type === NOTE)
      throw invalid("mergedInto 要是整理後的一般卡片，不能是另一張人類紀錄");
    if (target.project !== card.project)
      throw invalid("mergedInto 的卡要在同一個專案");
    if (card.status === "已完成")
      throw new ApiError(409, "ALREADY_DONE", "這張人類紀錄已經是已完成。");
    const at = nowIso();
    const { sets, logs } = statusChange(card, "已完成", me, at);
    const key = views.keyOf(target);
    invalidatePeople();
    await store.save(card, sets, [...logs, `已整理到 ${key}`], me, at);
    return views.view(await store.reload(card), await peopleMap(ctx), key);
  }

  // ---------- 一般欄位：每個函式檢查一種，把要改的放進 sets、logs ----------
  function editTexts({ card, body, sets, logs }: Edit) {
    for (const field of TEXTS) {
      const value = readText(body, field, { required: field === "title" });
      if (value === undefined || value === card[field]) continue;
      if (field === "title" && card.is_release && !versionTitle.test(value))
        throw invalid("版本卡需要以版本號開頭");
      sets[field] = value;
      logs.push(`${labelOf(field)}已修改`);
    }
  }
  async function editProject({ me, card, body, sets, logs }: Edit) {
    if (body.project === undefined || body.project === card.project) return;
    await parents.rejectProjectMove(card);
    releases.assertCanMove(card);
    const project = PROJECTS.find((id) => id === body.project);
    if (!project) throw invalid(`project 需為：${projectsOf(me).join("、")}`);
    if (me.kind === "ai" && !projectsOf(me).includes(project))
      throw new ApiError(
        403,
        "PROJECT_FORBIDDEN",
        "你不屬於這個專案，不能把卡片改到那個專案。",
      );
    sets.project = project;
    sets.proj_no = null; // 存好之後在新專案拿新號
    logs.push(`專案改為 ${project}（原卡號 ${views.keyOf(card)}）`);
  }
  async function editType({ me, card, body, sets, logs }: Edit) {
    if (body.type === undefined) return;
    const type = readType(body.type);
    if (type === card.type) return;
    if (type === DECISION || card.type === DECISION)
      throw new ApiError(
        400,
        "TYPE_LOCKED",
        "決策卡片的類型不能改，工作或阻塞卡片也不能改成決策。請另外建立一張。",
      );
    if (type === NOTE && me.kind !== "human")
      throw new ApiError(403, "HUMAN_ONLY", "只有人類能把卡片改成人類紀錄。");
    if (!parents.accepted(type)) {
      await parents.rejectProjectMove(card);
      releases.assertCanMove(card);
    }
    sets.type = type;
    logs.push(`類型改為 ${type}`);
    if (dropsNotes(card, body)) logs.push("改類型時刪掉卡上的紀錄");
  }
  /** 人類紀錄改成一般卡片：卡上的紀錄預設一起公開，也可以選擇刪掉 */
  const dropsNotes = (card: Card, { type, publishNotes }: Body) =>
    card.type === NOTE &&
    type !== undefined &&
    type !== NOTE &&
    publishNotes === false;
  /** 決策內容：還沒決定才能改；補充完自動換決策者決定 */
  function editDecision({ me, card, body, people, sets, logs }: Edit) {
    const touched = [
      ...DECISION_TEXTS.map(([field]) => field),
      "options",
      "deciderId",
    ].some((field) => body[field] !== undefined);
    if (!touched) return;
    if (card.type !== DECISION)
      throw invalid("只有決策卡片可以填決策者、問題或選項");
    if (card.decision_result)
      throw new ApiError(
        409,
        "DECIDED",
        "這張決策卡片已經決定了，不能再改決策內容；要重新討論請先把狀態改回「待確認」。",
      );
    const before = logs.length;
    for (const [field, column] of DECISION_TEXTS) {
      const value = readText(body, field, { required: field === "question" });
      if (value === undefined || value === card[column]) continue;
      sets[column] = value;
      logs.push(`${labelOf(field)}已修改`);
    }
    if (body.options !== undefined) {
      const options = JSON.stringify(readOptions(body.options));
      if (options !== (card.options || "[]")) {
        sets.options = options;
        logs.push("選項已修改");
      }
    }
    const isEdited = logs.length > before;
    const { wait_for_id: waitFor, proposer_id: proposer } = card;
    const isWaiting = card.status === "待確認";
    if (body.deciderId !== undefined && body.deciderId !== card.decider_id) {
      if (me.kind !== "human")
        throw new ApiError(403, "FORBIDDEN", "只有人類成員能更換決策者。");
      const decider = readDecider(people, body.deciderId);
      sets.decider_id = decider;
      logs.push(`決策者改為 ${people.get(decider)?.name}`);
      if (isWaiting && waitFor === card.decider_id) sets.wait_for_id = decider;
    }
    const decider = sets.decider_id || card.decider_id;
    if (
      isEdited &&
      isWaiting &&
      waitFor &&
      waitFor === proposer &&
      proposer !== decider
    ) {
      sets.wait_for_id = decider;
      logs.push(`已補充，改為等 ${people.get(decider ?? "")?.name} 決定`);
    }
  }
  function editPeople({ me, card, body, people, claiming, sets, logs }: Edit) {
    if (body.ownerId !== undefined) {
      const owner = readPerson(people, body.ownerId, "負責人");
      if (me.kind === "ai" && owner !== card.owner_id && owner !== me.id)
        throw new ApiError(
          403,
          "ASSIGN_OTHERS",
          "AI 不能直接把卡片轉給別人；請在 next 寫清楚要誰接手。",
        );
      if (owner !== card.owner_id) {
        const name = people.get(owner ?? "")?.name;
        sets.owner_id = owner;
        logs.push(
          claiming
            ? `${name} 認領了這張卡片`
            : `負責人改為 ${name || "未指派"}`,
        );
      }
    }
    if (body.waitForId !== undefined) {
      const waitFor = readPerson(people, body.waitForId, "等誰");
      if (waitFor === card.wait_for_id) return;
      // 決策卡等決策者不限同專案（決策者另有規則），改成等別人才要
      if (
        card.type === DECISION &&
        waitFor !== (sets.decider_id || card.decider_id)
      )
        assertSameProject(
          people,
          waitFor,
          sets.project || card.project,
          "等誰",
        );
      sets.wait_for_id = waitFor;
      logs.push(`等誰改為 ${people.get(waitFor ?? "")?.name || "不用等人"}`);
    }
  }
  async function editStatus({ me, card, body, claiming, sets, logs }: Edit) {
    if (body.status === undefined) return;
    const to = readStatus(body.status);
    if (to === card.status) return;
    if (me.kind === "ai" && !claiming) assertOwnerAi(me, card);
    await status.assertManual(card, to);
    const change = statusChange(card, to, me, nowIso());
    Object.assign(sets, change.sets);
    logs.push(...change.logs);
  }
  /** 改完之後，負責人和等誰還是同專案、人類紀錄還是只有人類 */
  function assertAssignees({ card, people, sets }: Edit) {
    const after = { ...card, ...sets };
    const isMoved = sets.project !== undefined;
    if (isMoved || sets.owner_id !== undefined)
      assertSameProject(people, after.owner_id, after.project, "負責人");
    if (after.type === NOTE)
      assertHumans(
        people,
        [after.owner_id, after.wait_for_id],
        sets.type === NOTE,
      );
    if (card.type !== DECISION && (isMoved || sets.wait_for_id !== undefined))
      assertSameProject(people, after.wait_for_id, after.project, "等誰");
  }

  async function saveEdit(ctx: Scope, edit: Edit) {
    const { me, card, body, people, claiming, sets, logs } = edit;
    if (!Object.keys(sets).length) return;
    invalidatePeople();
    const at = nowIso();
    await store.save(card, sets, logs, me, at);
    if (dropsNotes(card, body)) await store.dropNotes(card, me, at);
    if (sets.project !== undefined) await store.renumber(card);
    // 換了負責人或等誰就通知；自己認領的、人類紀錄不發
    const nameOf = (id: string) => people.get(id)?.name;
    const { owner_id: owner, wait_for_id: waitFor } = sets;
    const parts = owner ? [`負責人改為 ${nameOf(owner)}`] : [];
    if (waitFor) {
      const blocker = sets.blocker ?? card.blocker;
      parts.push(
        card.type === DECISION
          ? `請 ${nameOf(waitFor)} 決定`
          : `等 ${nameOf(waitFor)}${blocker ? `：${blocker}` : ""}`,
      );
    }
    if (parts.length && !claiming && (sets.type || card.type) !== NOTE)
      await tools.notify(
        ctx,
        me,
        card,
        [owner, waitFor],
        parts.join("；"),
        "edit",
      );
    if (sets.status)
      await status.after(ctx, me, card, card.status, sets.status);
    if (sets.owner_id !== undefined || sets.status)
      await syncFlow(card.seq, ctx);
  }

  async function patch(ctx: Scope, me: Viewer, id: string, body: Body) {
    const card = await store.load(id, me);
    if (Object.hasOwn(body, "parent")) return moveParent(ctx, me, card, body);
    if (card.type === NOTE && me.kind !== "human")
      return mergeNote(ctx, me, card, body);
    const claiming =
      me.kind === "ai" &&
      !card.owner_id &&
      body.ownerId === me.id &&
      card.type !== DECISION &&
      CLAIMABLE.includes(card.status);
    const changesStatus = () =>
      body.status !== undefined && readStatus(body.status) !== card.status;
    if (me.kind === "ai" && changesStatus() && (await isFlowManaged(card)))
      throw new ApiError(
        409,
        "FLOW_OWNS_STATUS",
        "這張卡的狀態由流程決定，請操作目前的步驟。",
      );
    if (!claiming) tools.requireEdit(me, card);
    if (body.version !== undefined && Number(body.version) !== card.version)
      throw conflict();
    if (changesStatus()) {
      const isAlone = Object.keys(body).every((key) =>
        STATUS_FIELDS.includes(key),
      );
      if (isAlone || (await isFlowManaged(card))) {
        if (me.kind === "human" && !isAlone)
          throw invalid("請單獨送出流程卡的狀態變更。");
        const to = readStatus(body.status);
        const reason = readStatusReason(body);
        const closedChildren = await status.change(
          ctx,
          me,
          card,
          to,
          reason,
          body,
        );
        return {
          ...views.view(await store.reload(card), await peopleMap(ctx)),
          ...(to === "已完成" ? { closedChildren } : {}),
        };
      }
    }
    const people = await peopleMap(ctx);
    const edit: Edit = {
      me,
      card,
      body,
      people,
      claiming,
      sets: {},
      logs: [],
    };
    editTexts(edit);
    await editProject(edit);
    await editType(edit);
    editDecision(edit);
    editPeople(edit);
    await editStatus(edit);
    assertAssignees(edit);
    await saveEdit(ctx, edit);
    const warnings =
      me.kind === "ai"
        ? typoWarnings(...TEXTS.map((field) => edit.sets[field]))
        : [];
    return {
      ...views.view(await store.reload(card), people),
      ...(warnings.length ? { warnings } : {}),
    };
  }

  const routes = new Hono<ApiEnv>().patch("/api/cards/:id", async (c) => {
    await guard(c);
    const body = await readJson(c.req.raw);
    return c.json(
      await patch(c.get("ctx"), c.get("me"), c.req.param("id"), body),
    );
  });
  return { routes };
}
