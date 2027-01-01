// 建卡：檢查欄位、套範本、決策卡、重複的卡、流程、通知
import { and, desc, eq, gt, notInArray } from "drizzle-orm";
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
  maxOf,
  readDecider,
  readOptions,
  readPerson,
  readStatus,
  readText,
  readType,
  sameProjectRule,
  type Body,
} from "./card-fields.ts";
import type { cardParents } from "./card-parents.ts";
import type { CardStore, FlowLock, NewCard } from "./card-store.ts";
import type { CardTools } from "./card-tools.ts";
import {
  CLOSED,
  DECISION,
  NOTE,
  type Card,
  type CardViews,
} from "./card-view.ts";
import { evaluateTemplateChecks } from "./card-template-checks.ts";
import { anyOf, type Orm } from "../db/client.ts";
import { card_msgs, cards, messages } from "../db/schema.ts";
import { typoWarnings } from "../messages/post-format.ts";

const MAX_REQUEST_ID = 128;
const MAX_MESSAGES = 10;
/** AI 在這段時間內建同標題的卡，多半是兩個對話各建一次 */
const TWIN_MS = 30 * 60_000;
const FIRST_STATUS: Record<string, string> = {
  阻塞: "受阻",
  [DECISION]: "待確認",
  [NOTE]: "進行中",
};

type Scope = Partial<RequestScope>;
/** 專案的卡片範本 */
interface Template {
  id: string;
  name: string;
  type?: string;
  titlePrefix?: string;
  reason?: string;
  criteria?: string;
  enabled?: boolean;
}
interface Deps {
  orm: Orm;
  readJson: ReadJson;
  /** 唯讀、密鑰、卡號：卡片的 API 都先過這關 */
  guard(c: Context<ApiEnv>): Promise<void>;
  nowIso(): string;
  randId(prefix: string): string;
  peopleMap(ctx: Scope): Promise<People>;
  PROJECTS: string[];
  projectsOf: {
    (person: Person): string[];
    /** 自己加入的，不含管理員看得到的 */
    joined(person: Person): string[];
  };
  templates: {
    resolveForCardCreate(
      project: string,
      query: string,
    ): Promise<{ tpl: Template | null; list: Template[] }>;
    bumpUsed(project: string, id: string): Promise<void>;
  };
  createFlowLock(
    project: string,
    type: string,
    chosen: unknown,
    me: Person,
    uid: string,
    at: string,
  ): Promise<FlowLock | null>;
  workflowOf(
    card: Card,
    ctx: Scope,
    me: Person,
  ): Promise<{ flowText?: string } | null>;
  /** 重算卡片流程；by：誰的動作 */
  syncFlow(seq: number, ctx: Scope, known: null, by: Person): Promise<unknown>;
  store: CardStore;
  views: Pick<CardViews, "keyOf" | "view">;
  parents: Pick<ReturnType<typeof cardParents>, "newParent" | "added" | "ref">;
  tools: Pick<CardTools, "notify">;
}

export function cardCreate({
  orm,
  readJson,
  guard,
  nowIso,
  randId,
  peopleMap,
  PROJECTS,
  projectsOf,
  templates,
  createFlowLock,
  workflowOf,
  syncFlow,
  store,
  views,
  parents,
  tools,
}: Deps) {
  const assertSameProject = sameProjectRule(projectsOf);
  const one = async (query: PromiseLike<Card[]>): Promise<Card | undefined> =>
    (await query)[0];
  /** AI 建卡時一起回流程的說明 */
  const flowTextFor = async (card: Card, ctx: Scope, me: Person) =>
    me.kind === "ai"
      ? { flowText: (await workflowOf(card, ctx, me))?.flowText }
      : {};

  // ---------- 讀進來 ----------
  function readProject(me: Person, value: unknown) {
    const mine = projectsOf(me);
    const joined = projectsOf.joined(me);
    const isMissing = value === undefined || value === null || value === "";
    if (isMissing && joined.length !== 1)
      throw invalid(`project 為必填：${mine.join("、")}`);
    const wanted = isMissing ? joined[0] : value;
    const project = PROJECTS.find((id) => id === wanted);
    if (!project) throw invalid(`project 需為：${mine.join("、")}`);
    if (!mine.includes(project))
      throw new ApiError(
        403,
        "PROJECT_FORBIDDEN",
        "你不屬於這個專案，不能在這個專案建卡。",
      );
    return project;
  }
  /** 用代號或名稱找範本；找不到不擋建卡，只提醒 */
  async function readTemplate(project: string, { templateId, template }: Body) {
    const query = [templateId, template]
      .map((value) => (typeof value === "string" ? value.trim() : ""))
      .find(Boolean);
    if (!query) return { template: null, missing: [] };
    const { tpl, list } = await templates.resolveForCardCreate(project, query);
    if (tpl) return { template: tpl, missing: [] };
    const names = list
      .filter(({ enabled }) => enabled !== false)
      .map(
        ({ name }) =>
          name
            .replace(/^[\p{Extended_Pictographic}\uFE0F\u200D\s]+/u, "")
            .trim() || name,
      );
    return {
      template: null,
      missing: [
        `找不到範本「${query}」，這個專案有：${names.join("、") || "目前沒有啟用的範本"}`,
      ],
    };
  }
  function readTitle(body: Body, template: Template | null) {
    const title = readText(body, "title", { required: true });
    if (title === undefined) throw invalid("title 為必填");
    const prefix = template?.titlePrefix ?? "";
    return prefix.trim() && !title.startsWith(prefix.trim())
      ? (prefix + title).slice(0, maxOf("title"))
      : title;
  }
  /** 決策卡：指定決策者（人類），建立後一定在等他。預設是自己，AI 預設是所屬人類 */
  function readDecision(
    me: Person,
    people: People,
    body: Body,
    title: string,
    status: string,
  ) {
    if (status !== "待確認")
      throw invalid("決策卡片建立時狀態固定為「待確認」");
    const decider = readDecider(
      people,
      body.deciderId ??
        (me.kind === "human" ? me.id : people.get(me.id)?.owner_id),
    );
    const options = readOptions(body.options);
    return {
      decider_id: decider,
      proposer_id: me.id,
      question: readText(body, "question") || title,
      recommendation: readText(body, "recommendation") ?? "",
      options: JSON.stringify(options),
      impact: readText(body, "impact") ?? "",
      after_next: readText(body, "afterNext") ?? "",
    };
  }
  async function readMessages({ messageIds }: Body) {
    const ids = Array.isArray(messageIds)
      ? [...new Set(messageIds.map(String))].slice(0, MAX_MESSAGES)
      : [];
    if (
      ids.length &&
      (await orm.$count(messages, anyOf(messages.id, ids))) !== ids.length
    )
      throw invalid("messageIds 有不存在的訊息");
    return ids;
  }

  // ---------- 建立 ----------
  async function create(ctx: Scope, me: Viewer, body: Body) {
    const requestId =
      typeof body.requestId === "string" ? body.requestId.trim() : "";
    if (!requestId || requestId.length > MAX_REQUEST_ID)
      throw invalid("requestId 為必填，長度 1～128");
    const people = await peopleMap(ctx);
    const sent = await one(
      orm
        .select()
        .from(cards)
        .where(
          and(eq(cards.created_by, me.id), eq(cards.request_id, requestId)),
        ),
    );
    if (sent)
      return {
        isNew: false,
        result: {
          ...views.view(sent, people),
          ...(await flowTextFor(sent, ctx, me)),
          duplicate: true,
        },
      };

    const project = readProject(me, body.project);
    const { template, missing } = await readTemplate(project, body);
    const type = readType(body.type ?? template?.type ?? "工作");
    const isDecision = type === DECISION;
    const isNote = type === NOTE;
    const parent = await parents.newParent(me, project, type, body.parent);
    if (isNote && me.kind !== "human")
      throw new ApiError(403, "HUMAN_ONLY", "人類紀錄只有人類能建立。");
    const title = readTitle(body, template);
    const reason = readText(body, "reason") ?? template?.reason ?? "";
    const criteria = readText(body, "criteria") ?? template?.criteria ?? "";
    const check = template
      ? evaluateTemplateChecks(template, { title, reason, criteria })
      : null;
    const failed: { section: string; label: string; detail: string }[] =
      check?.failed ?? [];
    const owner = readPerson(people, body.ownerId, "負責人");
    if (me.kind === "ai" && owner && owner !== me.id)
      throw new ApiError(
        403,
        "ASSIGN_OTHERS",
        "AI 不能直接把卡片指派給別人；負責人請留空或填自己，並在 next 寫清楚要誰接手。",
      );
    const status = readStatus(body.status ?? FIRST_STATUS[type] ?? "待整理");
    if (CLOSED.includes(status))
      throw invalid("新卡片不能直接是已完成或已封存");
    const asked = readPerson(people, body.waitForId, "等誰");
    if (
      !isDecision &&
      [body.deciderId, body.question, body.options].some(
        (value) => value !== undefined,
      )
    )
      throw invalid("只有決策卡片可以填決策者、問題或選項");
    const decision = isDecision
      ? readDecision(me, people, body, title, status)
      : null;
    const waitFor = decision ? decision.decider_id : asked;
    assertSameProject(people, owner, project, "負責人");
    if (!decision) assertSameProject(people, waitFor, project, "等誰");
    if (isNote) assertHumans(people, [owner, waitFor]);
    if (me.kind === "ai") {
      const twin = await one(
        orm
          .select()
          .from(cards)
          .where(
            and(
              eq(cards.created_by, me.id),
              eq(cards.title, title),
              eq(cards.project, project),
              gt(
                cards.created_at,
                new Date(Date.now() - TWIN_MS).toISOString(),
              ),
              notInArray(cards.status, CLOSED),
            ),
          )
          .orderBy(desc(cards.created_at))
          .limit(1),
      );
      if (twin)
        return {
          isNew: false,
          result: {
            ...views.view(twin, people),
            duplicate: true,
            warnings: [
              `30 分鐘內你已建過同標題的卡 ${views.keyOf(twin)}，回傳原卡、沒有重建；真的要另一張請改標題。`,
            ],
          },
        };
    }
    const messageIds = await readMessages(body);
    const at = nowIso();
    const uid = randId("card");
    const flow = await createFlowLock(project, type, body.flowId, me, uid, at);
    const next = readText(body, "next") ?? "";
    const blocker = readText(body, "blocker") ?? "";
    const row: NewCard & { uid: string } = {
      uid,
      type,
      title,
      reason,
      owner_id: owner,
      status,
      next,
      blocker,
      wait_for_id: waitFor,
      criteria,
      created_by: me.id,
      request_id: requestId,
      created_at: at,
      updated_at: at,
      ...decision,
      project,
      parent_seq: parent?.seq ?? null,
    };
    const { card, silent } = await store.add(row, flow);
    const nameOf = (id: string) => people.get(id)?.name;
    const skipped = [...new Set(failed.map(({ section }) => section))];
    await store.log(
      card,
      me,
      [
        template
          ? `用「${template.name}」建立${skipped.length ? `，略過提醒：${skipped.join("、")}` : ""}`
          : `建立卡片（類型：${type}）`,
        ...(decision ? [`等 ${nameOf(decision.decider_id)} 決定`] : []),
      ],
      at,
    );
    if (messageIds.length)
      await orm
        .insert(card_msgs)
        .values(
          messageIds.map((id) => ({ card_seq: card.seq, message_id: id })),
        )
        .onConflictDoNothing();
    if (parent) await parents.added(me, parent, card, at);
    if (template) await templates.bumpUsed(project, template.id);

    // 通知負責人、等誰、決策者，和交接一樣會叫醒 AI。人類紀錄不發群組訊息
    const who = [
      owner && `負責人 ${nameOf(owner)}`,
      waitFor && `等 ${nameOf(waitFor)}${decision ? " 決定" : ""}`,
    ].filter(Boolean);
    if (!isNote && !silent)
      await tools.notify(
        ctx,
        me,
        card,
        [owner, waitFor],
        `建立卡片${who.length ? `，${who.join("；")}` : ""}`,
        "create",
      );
    if (!isNote) await syncFlow(card.seq, ctx, null, me); // 馬上通知第一步的負責人

    const warnings = [
      ...missing,
      ...(me.kind === "ai" && failed.length
        ? [
            "以下段落還沒填（建議補上再開工）：\n" +
              failed.map(({ detail }) => `・ ${detail}`).join("\n"),
          ]
        : []),
      ...(me.kind === "ai"
        ? typoWarnings(
            title,
            reason,
            next,
            blocker,
            criteria,
            decision?.question,
            decision?.recommendation,
            decision?.impact,
          )
        : []),
    ];
    return {
      isNew: true,
      result: {
        ...views.view(await store.reload(card), people),
        ...(await flowTextFor(card, ctx, me)),
        ...(parent ? { parent: parents.ref(parent, people) } : {}),
        ...(template ? { template: template.name } : {}),
        ...(check
          ? {
              templateCheck: {
                passed: check.passed,
                total: check.total,
                failed: failed.map(({ section, label, detail }) => ({
                  section,
                  label,
                  detail,
                })),
              },
            }
          : {}),
        ...(warnings.length ? { warnings } : {}),
      },
    };
  }

  const routes = new Hono<ApiEnv>().post("/api/cards", async (c) => {
    await guard(c);
    const { isNew, result } = await create(
      c.get("ctx"),
      c.get("me"),
      await readJson(c.req.raw),
    );
    return c.json(result, isNew ? 201 : 200);
  });

  /** 伺服器代開的工作卡（知識庫整理卡）：負責人直接是指定的 AI；me＝按的人或上傳的人 */
  async function createFor(
    me: Person,
    card: Record<"title" | "reason" | "next" | "criteria", string> & {
      project: string;
      ownerId: string;
      requestId: string;
    },
  ) {
    const at = nowIso();
    const short = (field: "title" | "reason" | "next" | "criteria") =>
      card[field].slice(0, maxOf(field));
    const { card: made } = await store.addCard(
      {
        uid: randId("card"),
        type: "工作",
        title: short("title"),
        reason: short("reason"),
        owner_id: card.ownerId,
        status: "待處理",
        next: short("next"),
        blocker: "",
        criteria: short("criteria"),
        created_by: me.id,
        request_id: card.requestId,
        created_at: at,
        updated_at: at,
        project: card.project,
      },
      me,
    );
    await store.log(made, me, ["建立卡片（類型：工作）"], at);
    return { ...made, key: views.keyOf(made) };
  }
  return { routes, createFor };
}
