// 審查者：程式交出去前，先給「不是作者」的人或 AI 看過。規則在 review-rules.ts，程式差異在 review-changes.ts
// 設定存 app_settings 的 review＝{ [專案]: 設定 }；紀錄存 card_reviews（一列一個事件：送審、通過、要改、作廢）。
// 平台擋得了：審查者是作者或不符合規則、卡片沒通過就請人同意 commit、版本改了還拿舊的通過。擋不了：AI 在自己電腦直接 git commit。
import { and, eq, ne } from "drizzle-orm";
import { Hono, type Context } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type ByProject,
  type People,
  type Person,
  type RequestScope,
} from "../api.ts";
import {
  card_log,
  card_msgs,
  card_reviews,
  cards,
  docs,
  messages,
} from "../db/schema.ts";
import { outsideTransaction, keepSoFar } from "../request-transaction.ts";
import {
  DECLARATION,
  messageOf,
  readRequest,
  reviewChanges,
  totalsOf,
  type ChangesDeps,
} from "./review-changes.ts";
import { testGitHubRepo } from "./review-manifest.ts";
import {
  byName,
  kindOf,
  oldestFirst,
  personView,
  reviewPeople,
} from "./review-people.ts";
import {
  askMismatch,
  askVersions,
  canonicalRepo,
  changesText,
  COMMIT_ASK,
  compareUrl,
  comparisonsOf,
  DEFAULTS,
  githubRepo,
  needsReview,
  packDetails,
  readConfig,
  readModel,
  readStored,
  roundOf,
  rulesOfStep,
  sameVersion,
  SHARED_KEYS,
  shortVersion,
  stateOf,
  unpackDetails,
  type CardRules,
  type LogEntry,
  type ReviewConfig,
  type ReviewEvent,
  type ReviewStep,
  type StoredConfig,
} from "./review-rules.ts";

const LOG_KIND = "審查"; // card_log.via
type Card = typeof cards.$inferSelect;
/** 背景工作沒有請求，傳空的 */
type Scope = Partial<RequestScope>;
interface FlowRepo {
  url: string;
  allowContent?: boolean;
}

interface Deps extends ChangesDeps {
  projectsOf(person: Person): string[];
  roIn(person: Person, project: string): boolean;
  isManager(ctx: Scope, me: Person, project: string): Promise<boolean>;
  getJson(key: string): Promise<ByProject<StoredConfig> | null>;
  setJson(key: string, value: ByProject<StoredConfig>): Promise<unknown>;
  createMessage(
    ctx: Scope,
    me: Person,
    message: {
      project: string;
      text: string;
      recipientIds: string[];
      replyFrom?: string[];
      replyToMessageId?: string;
      requestId: string;
    },
  ): Promise<{ message: { messageId: string; sequence: number } }>;
  cardSeqByKey(key: string): Promise<number | null>;
  cardKey(card: Card): string | null;
  /** 這個人在專案裡的角色；用的是快取，先 loadRoles */
  roleNamesIn(person: Person, project: string): string[];
  loadRoles(): Promise<unknown>;
  /** 只看得到自己專案的人 */
  isolatedFrom(person: Person): boolean;
  /** 卡片在流程裡要審的步驟：undefined＝沒走流程，null＝流程沒有步驟要審 */
  flowReviewOf(card: Card, ctx?: Scope): Promise<ReviewStep | null | undefined>;
  /** 流程設定裡的程式庫；沒開流程是 null */
  flowReposOf(project: string, ctx?: Scope): Promise<FlowRepo[] | null>;
  /** 流程裡開了要審查的步驟 */
  projectFlowReview(project: string): Promise<object | null>;
  /** 流程的退回、通知；沒有要做的回 null */
  onReviewed(review: {
    c: Card;
    stepId: string;
    pass: boolean;
    reason: string;
    me: Person;
    ctx: Scope;
    authorId: string;
  }): Promise<{ text: string } | null>;
}

export function reviews(deps: Deps) {
  const {
    orm,
    readJson,
    randId,
    nowIso,
    peopleMap,
    projectsOf,
    roIn,
    isManager,
    getJson,
    setJson,
    createMessage,
    cardSeqByKey,
    cardKey,
    roleNamesIn,
    loadRoles,
    isolatedFrom,
    repoOf,
    repoKeyOf,
    gitFetch = fetch,
    flowReviewOf,
    flowReposOf,
    onReviewed,
    projectFlowReview,
  } = deps;
  const forbidden = (message: string) =>
    new ApiError(403, "FORBIDDEN", message);
  const keyOf = (card: Card) => cardKey(card) || `C-${card.seq + 100}`;
  const isMember = (me: Person, project: string) =>
    projectsOf(me).includes(project);
  const canWrite = (me: Person, project: string) =>
    isMember(me, project) && !roIn(me, project);

  // ---------- 規則 ----------
  const storedOf = async (project: string) =>
    (await getJson("review"))?.[project] ?? {};
  const configOf = async (project: string) =>
    readStored(await storedOf(project));
  /**
   * 能不能傳逐行內容只有一處可設：流程設定裡每個程式庫的「可傳程式內容」。
   * 專案沒開流程設定、或流程裡沒列到那個程式庫，才看 unlisted；沒給就是審查頁的「送審附 diff」（升級不改變既有行為）
   */
  async function contentAllowed(
    project: string,
    urls: string[] = [],
    unlisted?: boolean,
    ctx?: Scope,
  ) {
    const otherwise = unlisted ?? (await configOf(project)).diffUpload;
    const inFlow = await flowReposOf(project, ctx);
    if (!inFlow?.length) return otherwise;
    const targets = urls.length
      ? urls
      : ((await repoOf(project))?.items ?? []).map(({ url }) => url);
    if (!targets.length) return otherwise;
    return targets.every((url) => {
      const repo = inFlow.find(
        (item) => canonicalRepo(item.url) === canonicalRepo(url),
      );
      return repo ? repo.allowContent === true : otherwise;
    });
  }
  /** 這張卡用的規則：套到流程就照流程那一步，沒套流程看審查頁 */
  async function rulesOf(card: Card, ctx?: Scope): Promise<CardRules> {
    const shared = {
      ...(await configOf(card.project)),
      diffUpload: await contentAllowed(card.project, [], undefined, ctx),
    };
    const step = await flowReviewOf(card, ctx);
    return step === undefined ? shared : rulesOfStep(shared, step);
  }

  // ---------- 卡片與紀錄 ----------
  async function cardBySeq(seq: number | null) {
    if (!seq) return null;
    const [card] = await orm.select().from(cards).where(eq(cards.seq, seq));
    return card ?? null;
  }
  async function cardOf(c: Context<ApiEnv>) {
    const me = c.get("me");
    const id = c.req.param("id") ?? "";
    const old = /^C-(\d+)$/i.exec(id.trim());
    const seq = old ? Number(old[1]) - 100 : await cardSeqByKey(id);
    const card = seq && seq >= 1 ? await cardBySeq(seq) : null;
    if (!card) throw new ApiError(404, "NOT_FOUND", "找不到這張卡片");
    if (isolatedFrom(me) && !isMember(me, card.project))
      throw new ApiError(
        403,
        "CARD_FORBIDDEN",
        "這張卡屬於其他專案，你沒有權限查看。",
      );
    return card;
  }
  /** 審查事件，舊的在前。ask＝請同意 commit 的版本比對結果，不算審查事件 */
  const eventsOf = (seq: number) =>
    orm
      .select()
      .from(card_reviews)
      .where(and(eq(card_reviews.card_seq, seq), ne(card_reviews.ev, "ask")))
      .orderBy(...oldestFirst);
  const latestRound = async (seq: number) => roundOf(await eventsOf(seq));
  const stateFor = (
    events: ReviewEvent[],
    rules: ReviewConfig,
    people: People,
  ) => {
    const round = roundOf(events);
    return {
      round,
      state: stateOf(round, rules, (id) => people.get(id)?.kind === "human"),
    };
  };
  async function addLog(seq: number, me: Person, at: string, text: string) {
    await orm.insert(card_log).values({
      card_seq: seq,
      at,
      by_id: me.id,
      via: LOG_KIND,
      text: text.slice(0, 1000),
    });
  }
  async function linkMessage(seq: number, messageId: string) {
    await orm
      .insert(card_msgs)
      .values({ card_seq: seq, message_id: messageId })
      .onConflictDoNothing();
  }
  const { aiInfo, atRequest, reportModel, authorsOf, whyNot, eligible } =
    reviewPeople({ orm, nowIso, canWrite, roleNamesIn, loadRoles });
  const changes = reviewChanges(deps, {
    cardOf,
    keyOf,
    canWrite,
    isMember,
    configOf,
    rulesOf,
    contentAllowed,
    latestRound,
    addLog,
  });

  // ---------- 給別的模組用 ----------
  /** 卡片的審查欄（GET /api/cards/:id 與 aigile_card_get 會帶） */
  async function reviewOf(card: Card, ctx: Scope = {}) {
    const rules = await rulesOf(card, ctx);
    const all = await orm
      .select()
      .from(card_reviews)
      .where(eq(card_reviews.card_seq, card.seq))
      .orderBy(...oldestFirst);
    const events = all.filter(({ ev }) => ev !== "ask");
    if (rules.cards === "off" && !events.length) return null;
    const people = await peopleMap(ctx);
    const info = await aiInfo([
      ...new Set(
        events.flatMap((e) => [
          e.actor_id,
          ...(e.reviewer_id ? [e.reviewer_id] : []),
        ]),
      ),
    ]);
    const { state, round } = stateFor(events, rules, people);
    const { request } = round;
    const past = pastRounds(events, rules, people);
    const passed = events.findLast(({ ev }) => ev === "pass");
    const replyOf = (id: string) =>
      round.passes.find(({ actor_id }) => actor_id === id) ??
      (round.changes?.actor_id === id ? round.changes : null);
    const details = request && unpackDetails(request.comment);
    return {
      required: needsReview(rules, round),
      rule: {
        cards: rules.cards,
        need: rules.need,
        needHuman: rules.needHuman,
        differ: rules.differ,
        notOwner: rules.notOwner,
        humanPass: rules.humanPass,
        diffUpload: rules.diffUpload,
        ...(rules.fromFlow ? { fromFlow: true, who: rules.who } : {}),
        ...(rules.step ? { step: rules.step } : {}),
      },
      state,
      isCode: request ? request.is_code !== 0 : null,
      roundId: round.id || null,
      ...(request && details
        ? {
            version: request.version,
            requestedBy: personView(people, request.actor_id, info, request),
            requestedAt: request.at,
            ...details,
            messageId: request.message_id,
            diffDocId: request.diff_file || null,
            ...comparisonsOf(
              await repoOf(card.project),
              request.version,
              details,
            ),
            reviewers: round.reviewers.map((id) => {
              const reply = replyOf(id);
              return {
                ...personView(people, id, info, reply),
                result: reply?.ev ?? null,
              };
            }),
          }
        : {}),
      ...(round.changes
        ? {
            changes: {
              by: personView(
                people,
                round.changes.actor_id,
                info,
                round.changes,
              ),
              at: round.changes.at,
              comment: round.changes.comment,
              version: round.changes.version,
            },
          }
        : {}),
      ...(round.voided
        ? { voided: { at: round.voided.at, version: round.voided.version } }
        : {}),
      ...(passed
        ? {
            passed: {
              by: personView(people, passed.actor_id, info, passed),
              roundId: passed.message_id,
              at: passed.at,
              comment: passed.comment,
              version: passed.version,
            },
          }
        : {}),
      // 每則請同意 commit 的比對結果（發文時算好）：網頁照這個標綠框／紅框
      asks: Object.fromEntries(
        all
          .filter(({ ev }) => ev === "ask")
          .map((e) => {
            const { reviewed, mismatch } = JSON.parse(e.comment || "{}");
            return [
              e.message_id,
              { reviewed: reviewed || null, mismatch: mismatch || null },
            ];
          }),
      ),
      // 歷次紀錄，新的在前：帶當時的工具與模型（之後換模型不影響）
      history: events
        .map((e) => ({
          at: e.at,
          ev: e.ev,
          roundId: e.message_id,
          ...(e.ev === "request"
            ? {
                ...unpackDetails(e.comment),
                approvedBeforeVoid: past.approved.has(e.message_id),
                roundState: past.states.get(e.message_id) || state,
              }
            : {}),
          by: personView(
            people,
            e.actor_id,
            info,
            e.ev === "void" ? { tool: null, model: null } : e,
          ),
          version: e.version,
          ...(e.comment && e.ev !== "request" ? { comment: e.comment } : {}),
        }))
        .reverse(),
    };
  }
  /** 之前每一輪最後的狀態，和哪幾輪是通過之後才作廢的 */
  function pastRounds(
    events: ReviewEvent[],
    rules: ReviewConfig,
    people: People,
  ) {
    const states = new Map<string | null, string>();
    const approved = new Set<string | null>();
    let current: ReviewEvent[] = [];
    const stateNow = () => stateFor(current, rules, people).state;
    for (const event of events) {
      const id = current[0]?.message_id;
      if (event.ev === "request" && current.length && event.message_id !== id) {
        states.set(id, stateNow());
        current = [];
      }
      if (event.ev === "void" && current.length && stateNow() === "passed")
        approved.add(id);
      if (current.length || event.ev === "request") current.push(event);
    }
    return { states, approved };
  }

  /**
   * 請人同意 commit 之前：專案開了審查，這張卡要先通過（沒通過就擋）。版本比對只在這裡算一次，網頁只顯示結果：
   * 發文前算好 → 發文後 recordCommitAsk 記在這則訊息上（ev＝ask）；對不上只警告，審查不作廢
   */
  async function checkCommitAsk(
    me: Person,
    text: string,
    about: Pick<Card, "seq"> | null,
  ) {
    if (me.kind !== "ai" || !COMMIT_ASK.test(text)) return null;
    let card = await cardBySeq(about?.seq ?? null);
    if (!card)
      for (const [key] of text.matchAll(/\b[A-Z]{2,5}-\d+\b/g)) {
        card = await cardBySeq(await cardSeqByKey(key));
        if (card) break;
      }
    if (!card) return null;
    const rules = await rulesOf(card);
    if (rules.cards === "off" || rules.step?.beforeCommit === false)
      return null; // 要審的步驟在提交之後，就不擋請同意提交
    const { state, round } = stateFor(
      await eventsOf(card.seq),
      rules,
      await peopleMap({}),
    );
    if (!needsReview(rules, round)) return null; // 只審程式卡、作者標了不是程式卡
    if (state !== "passed" || !round.request)
      throw new ApiError(
        409,
        "REVIEW_REQUIRED",
        rules.step
          ? `流程「${rules.step.name}」要審查，這張卡還沒通過，不能請人同意 commit。請先送審（aigile_review_request），通過後再發。`
          : "這張卡還沒通過審查，不能請人同意 commit。請先送審（aigile_review_request），通過後再發。",
      );
    const { version, comment } = round.request;
    const asked = askVersions(text);
    return {
      card,
      reviewed: version,
      mismatch: asked.length
        ? askMismatch(
            asked,
            version,
            unpackDetails(comment).summary?.repositories,
          )
        : null,
    };
  }
  /** 只警告、不作廢：比對是從文字猜的，猜錯不能毀掉真的審查結果；真的改過，重新送審換版本時才作廢 */
  async function recordCommitAsk(
    me: Person,
    checked: Awaited<ReturnType<typeof checkCommitAsk>>,
    messageId: string,
  ) {
    if (!checked || !messageId) return null;
    const { card, reviewed, mismatch } = checked;
    const at = nowIso();
    await orm.insert(card_reviews).values({
      id: randId("rv"),
      card_seq: card.seq,
      project: card.project,
      ev: "ask",
      version: mismatch || reviewed,
      actor_id: me.id,
      comment: JSON.stringify({ reviewed, mismatch }),
      message_id: messageId,
      at,
    });
    if (!mismatch) return null;
    const [asked, passed] = [shortVersion(mismatch), shortVersion(reviewed)];
    await addLog(
      card.seq,
      me,
      at,
      `請同意 commit 寫的版本跟審過的對不上（審過 ${passed}，請示寫 ${asked}），審查沒有作廢，請人確認`,
    );
    return `請示寫的版本 ${asked} 跟審過的 ${passed} 對不上：畫面已標紅給所屬人類看，審查沒有作廢。程式真的改過就重新送審（aigile_review_request）；沒改過請在請示寫「版本：<審過的完整版本>」。`;
  }

  /** 還在等這個人回的審查；收件匣的「要你處理」也用 */
  async function waitingFor(ctx: Scope, me: Person) {
    const rows = await orm
      .selectDistinct({ seq: card_reviews.card_seq })
      .from(card_reviews)
      .where(
        and(
          eq(card_reviews.reviewer_id, me.id),
          eq(card_reviews.ev, "request"),
        ),
      );
    const people = await peopleMap(ctx);
    const info = await aiInfo();
    const items = [];
    for (const { seq } of rows.slice(-50)) {
      const card = await cardBySeq(seq);
      if (!card || (isolatedFrom(me) && !isMember(me, card.project))) continue;
      const { humanPass } = await rulesOf(card);
      const { request, waiting, id } = await latestRound(seq);
      if (!request || !waiting.includes(me.id)) continue;
      const [message] = request.message_id
        ? await orm
            .select({ seq: messages.seq })
            .from(messages)
            .where(eq(messages.id, request.message_id))
        : [];
      const details = unpackDetails(request.comment);
      items.push({
        cardId: keyOf(card),
        title: card.title,
        project: card.project,
        version: request.version,
        ...details,
        at: request.at,
        diffDocId: request.diff_file || null,
        ...comparisonsOf(await repoOf(card.project), request.version, details),
        author: personView(people, request.actor_id, info, request),
        messageId: request.message_id,
        roundId: id,
        sequence: message?.seq ?? null,
        humanPass,
        canApproveCommit: people.get(request.actor_id)?.owner_id === me.id,
      });
    }
    return items;
  }

  // ---------- API ----------
  async function settingsView(
    ctx: Scope,
    project: string,
    config: ReviewConfig,
    canEdit: boolean,
    log: LogEntry[],
  ) {
    const people = await peopleMap(ctx);
    const info = await aiInfo();
    const flow = await projectFlowReview(project);
    const inFlow = await flowReposOf(project);
    return {
      project,
      settings: { ...config, diffUpload: await contentAllowed(project) },
      canEdit,
      ...(inFlow?.length
        ? {
            contentFromFlow: inFlow.map(({ url, allowContent }) => ({
              url,
              allowContent: allowContent === true,
            })),
            contentLegacy: config.diffUpload,
          }
        : {}),
      eligible: await eligible(people, {
        project,
        rules: config,
        authors: [],
        info,
      }),
      // 專案裡的 AI 和它們現在的工具、模型；用來試算「某位 AI 寫的，誰可以審」
      ais: [...people.values()]
        .filter(
          (person) =>
            person.kind === "ai" &&
            person.status === "active" &&
            isMember(person, project),
        )
        .map(({ id }) => personView(people, id, info))
        .sort(byName),
      // 開了流程的專案，審查頁只留共用設定；flow 列出流程裡開了要審查的步驟
      ...(flow ? { flow, sharedKeys: SHARED_KEYS } : {}),
      log,
      declaration: DECLARATION,
      diffUploadDefault: DEFAULTS.diffUpload,
      github: githubRepo(await repoOf(project)),
    };
  }

  const routes = new Hono<ApiEnv>()
    .get("/api/projects/:id/review-settings", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const project = c.req.param("id");
      if (!isMember(me, project))
        throw new ApiError(403, "PROJECT_FORBIDDEN", "你不屬於這個專案。");
      const stored = await storedOf(project);
      return c.json(
        await settingsView(
          ctx,
          project,
          readStored(stored),
          await isManager(ctx, me, project),
          stored.log ?? [],
        ),
      );
    })
    .put("/api/projects/:id/review-settings", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const project = c.req.param("id");
      if (!isMember(me, project) || !(await isManager(ctx, me, project)))
        throw forbidden("只有專案負責人、管理員能改審查設定。");
      const body = await readJson(c.req.raw);
      const all = (await getJson("review")) ?? {};
      const before = readStored(all[project]);
      const next = readConfig(body, before);
      if (next.who === "members") {
        const people = await peopleMap(ctx);
        next.members = next.members.filter((id) => people.has(id));
      }
      const text = changesText(before, next).join("；");
      const log = [
        ...(text ? [{ at: nowIso(), by: me.id, byName: me.name, text }] : []),
        ...(all[project]?.log ?? []),
      ].slice(0, 30);
      all[project] = { ...next, log };
      await setJson("review", all);
      return c.json(await settingsView(ctx, project, next, true, log));
    })
    // AI 回報目前的模型（接上時：aigile_use、aigile_me 帶 model、接入檢查 --model）；送審、回覆審查另外帶
    .put("/api/me/model", async (c) => {
      const me = c.get("me");
      if (me.kind !== "ai") throw forbidden("只有 AI 回報模型");
      const model = readModel((await readJson(c.req.raw)).model);
      if (!model)
        throw invalid(
          "要帶 model（你目前用的完整模型代號，例：claude-opus-5-5）",
        );
      await reportModel(me, model, "checkin");
      return c.json({ model, via: "checkin" });
    })
    .post("/api/projects/:id/repo/test", async (c) => {
      const project = c.req.param("id");
      if (!(await isManager(c.get("ctx"), c.get("me"), project)))
        throw forbidden("只有專案負責人或管理員能測試連線");
      const { url, branch, readKey } = await readJson(c.req.raw);
      const typed = typeof readKey === "string" ? readKey.trim() : "";
      if (typed && (typed.length > 255 || !/^[!-~]+$/.test(typed)))
        throw invalid("讀取金鑰格式不對（不能有空白或中文，最多 255 字）");
      try {
        // 剛填還沒存的金鑰優先；沒填就用這個網址已存的。金鑰不回傳、不寫進錯誤
        const token = typed || (await repoKeyOf(project, url));
        return c.json(
          await outsideTransaction(() =>
            testGitHubRepo(url, branch, gitFetch, token),
          ),
        );
      } catch (error) {
        throw invalid(messageOf(error));
      }
    })
    // 送審：作者做完呼叫，附版本、說明；審查者可指定（不符合規則直接回錯誤），不指定平台自動挑
    .post("/api/cards/:id/review-request", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const card = await cardOf(c);
      const { project } = card;
      const body = await readJson(c.req.raw);
      const asked = readRequest(body);
      const { version, note, branch, diffDocId, isCode } = asked;
      if (!canWrite(me, project))
        throw forbidden("你不在這個專案或是唯讀，不能送審。");
      const rules = await rulesOf(card);
      const people = await peopleMap(ctx);
      if (diffDocId) {
        if (!rules.diffUpload)
          throw new ApiError(
            403,
            "DIFF_UPLOAD_OFF",
            "這個專案沒有開「送審可以上傳 diff」；請只附版本與分支，審查者自己到 git 看。",
          );
        const [doc] = await orm
          .select({ project: docs.project, deleted: docs.deleted_at })
          .from(docs)
          .where(eq(docs.id, diffDocId));
        if (!doc || doc.deleted || doc.project !== project)
          throw invalid("diffDocId 不是這個專案的文件");
      }
      const events = await eventsOf(card.seq);
      const { round } = stateFor(events, rules, people);
      await reportModel(me, asked.model, "request");
      // 作者用現在的工具與模型：帶來的，沒帶就用最近一次回報的
      const now = await aiInfo();
      const info = atRequest(now, events);
      const mine =
        me.kind === "ai"
          ? {
              tool: now.tools.get(me.id) || info.tools.get(me.id) || null,
              model:
                asked.model ||
                now.models.get(me.id) ||
                info.models.get(me.id) ||
                null,
            }
          : { tool: null, model: null };
      info.tools.set(me.id, mine.tool);
      info.models.set(me.id, mine.model);

      const eligibility = {
        project,
        rules,
        authors: authorsOf(events, people, me),
        info,
      };
      await loadRoles();
      let chosen: string[];
      if (asked.reviewerId) {
        const reviewer = people.get(asked.reviewerId);
        const why = whyNot(reviewer, eligibility);
        if (why)
          throw new ApiError(
            400,
            "REVIEWER_NOT_ALLOWED",
            `${reviewer?.name || asked.reviewerId} 不能審這張卡：${why}。`,
          );
        chosen = [asked.reviewerId];
      } else
        chosen = round.reviewers.filter(
          (id) => !whyNot(people.get(id), eligibility),
        ); // 改完重新送審：預設還是同一位
      const isHuman = (id: string) => people.get(id)?.kind === "human";
      const pool = (await eligible(people, eligibility)).map(
        ({ participantId }) => participantId,
      );
      const humansFirst = rules.needHuman && !chosen.some(isHuman);
      for (const id of [...(humansFirst ? pool.filter(isHuman) : []), ...pool])
        if (chosen.length < rules.need && !chosen.includes(id)) chosen.push(id);
      if (!chosen.length)
        throw new ApiError(
          409,
          "NO_REVIEWER",
          "找不到符合這個專案審查規則的審查者（審查者不能是作者）。請專案負責人到專案設定 › 審查調整，或指定審查者。",
        );
      const reviewers = chosen
        .slice(0, rules.need)
        .flatMap((id) => people.get(id) ?? []);

      const at = nowIso();
      const cardId = keyOf(card);
      const { selected, fetched, issue, fallback } = await changes.forRequest(
        card,
        body,
        asked,
        rules,
      );
      const comment = packDetails({
        note,
        tests: asked.tests,
        branch,
        repo: selected?.name || null,
        fetchIssue: issue,
        fallback,
        origins:
          fallback && Array.isArray(body.origins) ? body.origins : undefined,
        ...(asked.local && fallback ? { local: true } : {}),
        summary: fetched && totalsOf(fetched.manifest.files),
      });
      // 群組訊息（作者名義）：AI 審查者用 replyFrom 叫醒；人進「要你處理」的審查清單（不另外佔 replyFrom）
      const names = reviewers.map(({ name }) => name);
      const compare = compareUrl(selected, version, branch);
      const text = [
        `[交接] ${names.map((name) => "@" + name).join(" ")} ${cardId} 請你審查：${card.title}`,
        `版本：${version}${branch ? `（分支 ${branch}）` : ""}`,
        `改了什麼、怎麼驗證：${note}`,
        ...(diffDocId
          ? [`diff：專案文件 ${diffDocId}`]
          : compare
            ? [`比較：${compare}`]
            : []),
        `審完用 aigile_review（cardId ${cardId}、version 照上面、roundId＝這則訊息的 messageId、result pass／changes、意見）。`,
      ].join("\n");
      const firstAi = reviewers.find(({ kind }) => kind === "ai");
      const {
        message: { messageId, sequence },
      } = await createMessage(ctx, me, {
        project,
        text: text.slice(0, 4000),
        recipientIds: reviewers.map(({ id }) => id),
        ...(firstAi ? { replyFrom: [firstAi.id] } : {}),
        requestId: `review:${card.seq}:${version}:${at}`,
      });
      const event = {
        card_seq: card.seq,
        project,
        version,
        actor_id: me.id,
        at,
      };
      const passed = events.findLast(({ ev }) => ev === "pass");
      if (passed && !sameVersion(passed.version, version) && !round.voided)
        await orm
          .insert(card_reviews)
          .values({ ...event, id: randId("rv"), ev: "void" }); // 程式改過：原本的通過作廢
      if (fetched) await changes.save(card, messageId, version, fetched, at);
      await orm.insert(card_reviews).values(
        reviewers.map((reviewer) => ({
          ...event,
          ...mine,
          id: randId("rv"),
          ev: "request",
          reviewer_id: reviewer.id,
          reviewer_kind: kindOf(reviewer),
          comment,
          diff_file: diffDocId,
          is_code: isCode ? 1 : 0,
          message_id: messageId,
        })),
      );
      await addLog(
        card.seq,
        me,
        at,
        `${me.name} ${round.request ? "重新送審" : "送審"} ${shortVersion(version)}，審查者 ${names.join("、")}：${note}`,
      );
      await linkMessage(card.seq, messageId);
      await changes.filesChanged(
        card,
        fetched?.manifest.files ?? [],
        me,
        at,
        ctx,
      );
      return c.json({
        cardId,
        version,
        reviewers: reviewers.map(({ id }) => personView(people, id, info)),
        messageId,
        sequence,
        ...(issue ? { warnings: [issue] } : {}),
        ...(fallback ? { fallback } : {}),
        ...(fetched ? { changeSource: "從主機取得" } : {}),
      });
    })
    // 回覆審查：pass／changes；只有這一輪的審查者能回，版本要對得上
    .post("/api/cards/:id/review", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const card = await cardOf(c);
      const body = await readJson(c.req.raw);
      const { result } = body;
      if (result !== "pass" && result !== "changes")
        throw invalid("result 只能是 pass 或 changes");
      const version = String(body.version ?? "").trim();
      const comment = String(body.comment ?? "").trim();
      if (comment.length > 1000) throw invalid("comment 最多 1000 字");
      if (result === "changes" && !comment)
        throw invalid("要改要寫一句意見（comment）");
      const model = readModel(body.model);
      const rules = await rulesOf(card);
      const people = await peopleMap(ctx);
      const events = await eventsOf(card.seq);
      const { round } = stateFor(events, rules, people);
      const { request } = round;
      const refuse = (status: number, code: string, message: string) =>
        new ApiError(status, code, message);
      if (!request) throw refuse(409, "NOT_REQUESTED", "這張卡還沒送審。");
      if (!round.reviewers.includes(me.id))
        throw refuse(403, "NOT_REVIEWER", "你不是這一輪的審查者。");
      const authors = authorsOf(events, people);
      if (authors.some(({ id }) => id === me.id))
        throw refuse(403, "REVIEWER_IS_AUTHOR", "審查者不能是作者。");
      await reportModel(me, model, "review");
      keepSoFar(); // 審查者這一刻的模型（中途換了模型，這裡就會擋「同一個模型」）
      const info = atRequest(await aiInfo(), events);
      await loadRoles();
      const why = whyNot(people.get(me.id), {
        project: card.project,
        rules,
        authors,
        info,
      });
      if (why)
        throw refuse(
          403,
          "REVIEWER_NOT_ALLOWED",
          `${me.name} 現在不能審這張卡：${why}。`,
        );
      if (round.voided || round.changes)
        throw refuse(
          409,
          "REVIEW_CLOSED",
          "這一輪已經結束（要改或作廢），等作者重新送審。",
        );
      const already = () =>
        refuse(409, "ALREADY_REVIEWED", "你已經回覆過這一輪了。");
      if (!round.waiting.includes(me.id)) throw already();
      const roundId = String(body.roundId ?? "");
      if (roundId && roundId !== round.id)
        throw refuse(
          409,
          "ROUND_CHANGED",
          "作者已經重新送審，你看到的是舊的一輪。請重新讀卡（aigile_card_get）再回覆。",
        );
      const sentBefore = events.some(
        (e) =>
          e.ev === "request" &&
          e.reviewer_id === me.id &&
          e.message_id !== round.id &&
          sameVersion(e.version, request.version),
      );
      if (!roundId && sentBefore)
        throw refuse(
          409,
          "ROUND_REQUIRED",
          "這個版本送給你審過不只一輪，分不出你回的是哪一輪。請重新讀卡，回覆時帶 roundId（送審訊息的 messageId）。",
        );
      if (!sameVersion(version, request.version))
        throw refuse(
          409,
          "VERSION_MISMATCH",
          `送審的版本是 ${request.version}，你回覆的是 ${version || "（空白）"}；請照送審的版本回覆。`,
        );

      const at = nowIso();
      const cardId = keyOf(card);
      const pass = result === "pass";
      const [vote] = await orm
        .insert(card_reviews)
        .values({
          id: randId("rv"),
          card_seq: card.seq,
          project: card.project,
          ev: result,
          version: request.version,
          actor_id: me.id,
          reviewer_id: me.id,
          reviewer_kind: kindOf(me),
          tool: me.kind === "ai" ? info.tools.get(me.id) || null : null,
          model: me.kind === "ai" ? info.models.get(me.id) || null : null,
          comment,
          message_id: request.message_id,
          at,
        })
        .onConflictDoNothing()
        .returning({ id: card_reviews.id });
      if (!vote) throw already();
      await addLog(
        card.seq,
        me,
        at,
        `${me.name} 審 ${shortVersion(request.version)}：${pass ? "通過" : "要改"}${comment ? "。意見：" + comment : ""}`,
      );
      // 流程的「要審查」被退件要計次、照設定退回；通過了看要不要通知點頭的人
      const sent = rules.step
        ? await onReviewed({
            c: card,
            stepId: rules.step.id,
            pass,
            reason: comment,
            me,
            ctx,
            authorId: request.actor_id,
          }).catch((error: unknown) => {
            console.error("flow v2 review hook failed:", messageOf(error));
            return null;
          })
        : null;
      const after = stateFor(await eventsOf(card.seq), rules, people);
      const state = after.round.id === round.id ? after.state : "waiting"; // 投票期間作者又重新送審：這票屬於舊的一輪，不算新一輪通過
      const author = people.get(request.actor_id);
      // 整輪通過才算（要 2 位時兩位都過）；專案設定「通過就算同意 commit」，而且審查者是作者 AI 的主人
      const approves =
        pass &&
        state === "passed" &&
        body.approveCommit === true &&
        me.kind === "human" &&
        rules.humanPass === "combined" &&
        author?.owner_id === me.id;
      const [asked] =
        approves && request.message_id
          ? await orm
              .select({ id: messages.id, seq: messages.seq })
              .from(messages)
              .where(eq(messages.id, request.message_id))
          : [];
      // 群組只發一句短通知（意見寫在卡片紀錄）；叫醒作者（AI）接著做
      const text = asked
        ? `[回覆] 同意 commit（針對第 ${asked.seq} 則），請附完整 40 碼 SHA。審查通過${comment ? "：" + comment : ""}`
        : `[通知] ${cardId} 審查：${pass ? "通過" : "要改"}（${me.name}）${pass && state !== "passed" ? "，還要再 1 位通過" : ""}${sent ? "，" + sent.text : ""}`;
      const {
        message: { messageId },
      } = await createMessage(ctx, me, {
        project: card.project,
        text: text.slice(0, 4000),
        ...(asked ? { replyToMessageId: asked.id } : {}),
        recipientIds: author ? [author.id] : [],
        ...(author?.kind === "ai" && !asked ? { replyFrom: [author.id] } : {}),
        requestId: `reviewed:${card.seq}:${me.id}:${at}`,
      });
      await linkMessage(card.seq, messageId);
      return c.json({
        cardId,
        result,
        state,
        messageId,
        ...(asked ? { approvedCommit: true } : {}),
      });
    })
    .get("/api/reviews/mine", async (c) =>
      c.json({ items: await waitingFor(c.get("ctx"), c.get("me")) }),
    );

  return {
    routes: routes.route("/", changes.routes),
    reviewOf,
    waitingFor,
    uploadsOf: changes.uploadsOf,
    checkCommitAsk,
    recordCommitAsk,
    aiInfo,
  };
}
