// 上線批次：一次上線的卡片、程式庫 SHA 和動作，每改一次加一版。同意訊息引用批次和版本，批次一改，舊的同意就作廢
// 另外兩件跟上線有關的例外也在這裡：緊急流程、不用重審
import { and, desc, eq, ne } from "drizzle-orm";
import { Hono, type Context } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type ByProject,
  type People,
  type Person,
  type ReadJson,
  type RequestScope,
  type Viewer,
} from "./api.ts";
import { anyOf, type Orm } from "./db/client.ts";
import {
  batch_versions,
  batches,
  card_exceptions,
  card_log,
  cards,
  review_change_sets,
} from "./db/schema.ts";
import { selectWorkflow } from "./workflow.js";

const ACTIONS = ["pushMain", "migrate", "deploy"];
const STATUSES = ["open", "released", "cancelled"];
const RELATIONS = ["ancestor", "sameTree", "different"];
const SHA = /^[0-9a-f]{40}$/;
const SQL_FILE = /^(?:[-\w.]+\/)*[-\w.]+\.sql$/;
const REFERENCE =
  /^[ \t]*批次[ \t]*[:：][ \t]*(bat_[A-Za-z0-9_-]+)[ \t]+v([1-9]\d*)[ \t]*$/gm;

type Card = typeof cards.$inferSelect;
type Batch = typeof batches.$inferSelect;
type CardException = typeof card_exceptions.$inferSelect;
interface Repo {
  name: string;
  url: string;
}
interface Target {
  repo: string;
  sha: string;
}
interface Proof {
  cardId: string;
  repo: string;
  fromSha: string;
  toSha: string;
  relation: string;
}
/** batches.content 存的 JSON；欄位順序不能改，有沒有改變是比對整段文字 */
interface Content {
  cards: string[];
  repositories: Target[];
  migrations: { repo: string; file: string }[];
  actions: string[];
  comparisons: Proof[];
}
/** reviews.js 的 reviewOf 裡這裡用到的 */
interface Review {
  state: string;
  roundId: string | null;
  repo?: string;
  version?: string;
  passed?: { by?: { participantId: string } };
  reviewers?: { participantId: string; result: string | null }[];
}
interface Step {
  name: string;
  action: string;
  assignee: { kind: string; id: string };
}
interface Flow {
  steps: Step[];
}
/** 專案的流程設定，內容由 workflow.js 解讀 */
type Workflow = Parameters<typeof selectWorkflow>[0];
/** 訊息裡請人同意的一項 */
interface AskedItem {
  action: string;
  repo?: string;
  sha?: string;
}
type Scope = RequestScope | undefined;

interface Deps {
  orm: Orm;
  projectsOf(person: Person): string[];
  reposMap(): Promise<ByProject<{ items: Repo[] }>>;
  workflowOf(projects: string[]): Promise<ByProject<Workflow>>;
  reviewOf(card: Card, ctx: Scope): Promise<Review | null>;
  cardSeqByKey(id: string): Promise<number | null>;
  cardKey(card: Card): string;
  isManager(ctx: Scope, me: Person, project: string): Promise<boolean>;
  peopleMap(ctx: Scope): Promise<People>;
  assertWritable(me: Viewer, project: string): Promise<void>;
  readJson: ReadJson;
  randId(prefix: string): string;
  nowIso(): string;
  /** 這個人在專案裡的角色 */
  roleNamesIn(person: Person, project: string): string[];
  /** 角色是快取，比對前先載入 */
  memberReady(): Promise<unknown>;
}

const notFound = (message: string) => new ApiError(404, "NOT_FOUND", message);
const denied = (message: string) => new ApiError(403, "FORBIDDEN", message);
const batchChanged = () =>
  new ApiError(409, "BATCH_VERSION_CHANGED", "批次版本已變更，請重讀後再修改");

/** 請求裡的一個物件；不是物件就當成什麼都沒填，由欄位檢查回報 */
const fieldsOf = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value ? { ...value } : {};
/** 只有一項的陣列也會過，這是搬過來之前就有的行為 */
const isSha = (value: unknown): value is string =>
  SHA.test(String(value || ""));
const isOneOf = (options: string[], value: unknown): value is string =>
  typeof value === "string" && options.includes(value);
function listOf(value: unknown, max: number, message: string, min = 0) {
  if (!Array.isArray(value) || value.length < min || value.length > max)
    throw invalid(message);
  return value as unknown[]; // Array.isArray 只推得出 any[]
}
function unique<Item>(
  items: Item[],
  key: (item: Item) => unknown,
  message: string,
) {
  if (new Set(items.map(key)).size !== items.length) throw invalid(message);
  return items;
}
function reasonOf(body: Record<string, unknown>) {
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (!reason || reason.length > 500) throw invalid("原因必填，最多 500 字");
  return reason;
}

const plainUrl = (url: string) => url.replace(/\/+$/, "").toLowerCase();
/** 用名稱或網址指程式庫都可以 */
const isRepo = (repo: { name?: string; url: string }, value: unknown) =>
  typeof value === "string" &&
  (repo.name === value || plainUrl(repo.url) === plainUrl(value));
const repoUrl = (repos: Repo[], value: unknown) =>
  repos.find((repo) => isRepo(repo, value))?.url;

/** 訊息引用的批次：null＝沒引用；沒有 id＝引用寫錯，不算數 */
function batchReference(
  text: unknown,
): { id?: string; version?: number } | null {
  const message = String(text || "");
  const lines = message.match(/^[ \t]*批次[ \t]*[:：].*$/gm);
  if (!lines) return null;
  const [found] = message.matchAll(REFERENCE);
  return found && lines.length === 1 && Number.isSafeInteger(Number(found[2]))
    ? { id: found[1], version: Number(found[2]) }
    : {};
}

const contentOf = (row: Pick<Batch, "content">): Content =>
  JSON.parse(row.content);
const batchView = (row: Batch) => ({
  id: row.id,
  project: row.project,
  version: row.version,
  status: row.status,
  ...contentOf(row),
  createdBy: row.created_by,
  createdAt: row.created_at,
  updatedBy: row.updated_by,
  updatedAt: row.updated_at,
});

/** 這張卡現在走哪個流程；最近一次緊急切換是開的就走緊急流程。exceptions 新的在前 */
function flowFor(
  definition: Workflow | undefined,
  card: Pick<Card, "type">,
  exceptions: CardException[],
): Flow | null | undefined {
  const latest = exceptions.find(({ kind }) => kind === "emergency");
  return (
    definition &&
    selectWorkflow(
      definition,
      card.type,
      !!JSON.parse(latest?.details || "{}").on,
    )
  );
}

export function releaseBatches({
  orm,
  projectsOf,
  reposMap,
  workflowOf,
  reviewOf,
  cardSeqByKey,
  cardKey,
  isManager,
  peopleMap,
  assertWritable,
  readJson,
  randId,
  nowIso,
  roleNamesIn,
  memberReady,
}: Deps) {
  const newestFirst = [desc(batches.updated_at), desc(batches.id)];
  /** 這張卡的例外，新的在前 */
  const except = (seq: number) =>
    orm
      .select()
      .from(card_exceptions)
      .where(eq(card_exceptions.card_seq, seq))
      .orderBy(desc(card_exceptions.seq));
  const reposOf = async (project: string) =>
    (await reposMap())[project]?.items ?? [];
  const workflowFor = async (project: string) =>
    (await workflowOf([project]))[project];

  async function cardById(id: string) {
    const seq = await cardSeqByKey(id);
    if (!seq) return null;
    const [card] = await orm.select().from(cards).where(eq(cards.seq, seq));
    return card ?? null;
  }
  async function cardIn(project: string, id: string) {
    const card = await cardById(id);
    return card?.project === project ? card : null;
  }
  async function visibleCard(c: Context<ApiEnv>) {
    const card = await cardById(c.req.param("id") ?? "");
    if (!card || !projectsOf(c.get("me")).includes(card.project))
      throw notFound("找不到這張卡");
    return card;
  }
  function memberProject(c: Context<ApiEnv>) {
    const project = c.req.param("id") ?? "";
    if (!projectsOf(c.get("me")).includes(project))
      throw notFound("找不到這個專案");
    return project;
  }
  async function projectBatch(c: Context<ApiEnv>) {
    const project = memberProject(c);
    const [row] = await orm
      .select()
      .from(batches)
      .where(
        and(
          eq(batches.id, c.req.param("batchId") ?? ""),
          eq(batches.project, project),
        ),
      );
    if (!row) throw notFound("找不到這個批次");
    return row;
  }

  /** 專案負責人，或每一張卡的流程都指定他整合、推主分支 */
  async function assertCanChange(
    c: Context<ApiEnv>,
    project: string,
    list: Card[],
  ) {
    const me = c.get("me");
    await assertWritable(me, project);
    if (await isManager(c.get("ctx"), me, project)) return;
    await memberReady();
    const definition = await workflowFor(project);
    const allowed = await Promise.all(
      list.map(async (card) =>
        flowFor(definition, card, await except(card.seq))?.steps.some(
          ({ action, assignee }) =>
            ["integrate", "pushMain"].includes(action) &&
            (assignee.kind === "person"
              ? assignee.id === me.id
              : roleNamesIn(me, project).includes(assignee.id)), // 人類看專案角色
        ),
      ),
    );
    if (!allowed.length || !allowed.every(Boolean))
      throw denied("只有整合、推主分支的負責人或專案負責人能改批次");
  }

  /** 檢查請求的內容，並排成固定順序（內容一樣，存的文字就一樣） */
  async function normalize(project: string, body: Record<string, unknown>) {
    const repos = await reposOf(project);
    const found = await Promise.all(
      listOf(body.cards, 50, "cards 需為 1 到 50 個卡號", 1).map((id) =>
        typeof id === "string" && id.length <= 80 ? cardIn(project, id) : null,
      ),
    );
    const list = found.filter((card) => card !== null);
    if (list.length !== found.length) throw invalid("批次只能加入同專案的卡片");
    const keys = unique(list.map(cardKey), (id) => id, "批次卡號重複").sort();

    const repositories = unique(
      listOf(body.repositories, 5, "repositories 需為 1 到 5 個程式庫", 1).map(
        (value): Target => {
          const row = fieldsOf(value);
          const repo = repoUrl(repos, row.repo);
          if (!repo || !isSha(row.sha))
            throw invalid("批次需填專案程式庫與 40 碼 SHA");
          return { repo, sha: row.sha };
        },
      ),
      ({ repo }) => repo,
      "批次程式庫重複",
    ).sort((a, b) => a.repo.localeCompare(b.repo));
    const targets = new Map(repositories.map(({ repo, sha }) => [repo, sha]));

    const actions = unique(
      listOf(body.actions, 3, "actions 需指定批次動作", 1),
      (action) => action,
      "動作重複",
    )
      .map((action) => {
        if (!isOneOf(ACTIONS, action))
          throw invalid("批次動作只收推主分支、遷移與部署");
        return action;
      })
      .sort();

    const migrations = unique(
      listOf(body.migrations ?? [], 100, "migrations 格式不符").map((value) => {
        const { repo: name, file } = fieldsOf(value);
        const repo = repoUrl(repos, name);
        if (
          !repo ||
          !targets.has(repo) ||
          typeof file !== "string" ||
          file.length > 200 ||
          !SQL_FILE.test(file) ||
          file.split("/").some((part) => part === "." || part === "..")
        )
          throw invalid("遷移必須指定批次內的程式庫與 SQL 檔名");
        return { repo, file };
      }),
      ({ repo, file }) => JSON.stringify([repo, file]),
      "遷移檔重複",
    ).sort(
      (a, b) => a.repo.localeCompare(b.repo) || a.file.localeCompare(b.file),
    );
    if (actions.includes("migrate") !== !!migrations.length)
      throw invalid("遷移動作與遷移檔需同時指定");

    const comparisons = unique(
      listOf(body.comparisons ?? [], 250, "comparisons 格式不符").map(
        (value): Proof => {
          const row = fieldsOf(value);
          const repo = repoUrl(repos, row.repo);
          const toSha = repo && targets.get(repo);
          if (
            !isOneOf(keys, row.cardId) ||
            !repo ||
            !toSha ||
            !isSha(row.fromSha) ||
            row.toSha !== toSha ||
            !isOneOf(RELATIONS, row.relation)
          )
            throw invalid("比對需對上批次卡號、程式庫與上線 SHA");
          return {
            cardId: row.cardId,
            repo,
            fromSha: row.fromSha,
            toSha,
            relation: row.relation,
          };
        },
      ),
      ({ cardId, repo }) => JSON.stringify([cardId, repo]),
      "同一張卡與程式庫只能附一份比對",
    ).sort(
      (a, b) =>
        a.cardId.localeCompare(b.cardId) || a.repo.localeCompare(b.repo),
    );
    const content: Content = {
      cards: keys,
      repositories,
      migrations,
      actions,
      comparisons,
    };
    return { cards: list, content };
  }

  /** 每個程式庫審查通過的 SHA，加上之後記了「不用重審」的 */
  async function reviewedShas(
    card: Card,
    review: Review | null,
    repos: Repo[],
    exceptions: CardException[],
  ) {
    const passed = new Map<string, Set<string>>();
    if (review?.state !== "passed") return passed;
    const [saved] = review.roundId
      ? await orm
          .select({ manifest: review_change_sets.manifest })
          .from(review_change_sets)
          .where(
            and(
              eq(review_change_sets.card_seq, card.seq),
              eq(review_change_sets.round_id, review.roundId),
            ),
          )
      : [];
    const manifest: {
      origin?: string;
      repositories?: {
        origin?: string;
        url?: string;
        repo?: string;
        sha?: string;
      }[];
    } | null = saved ? JSON.parse(saved.manifest) : null;
    for (const row of manifest?.repositories ?? []) {
      const repo = repoUrl(repos, row.origin || row.url || row.repo);
      if (repo && isSha(row.sha)) passed.set(repo, new Set([row.sha]));
    }
    // 只審一個程式庫的：送審時有寫就用那個；沒寫而專案只有一個，就是它
    const named = review.repo || manifest?.origin;
    const single = named
      ? repoUrl(repos, named)
      : repos.length === 1
        ? repos[0].url
        : null;
    if (single && !passed.has(single) && isSha(review.version))
      passed.set(single, new Set([review.version]));
    // 從舊到新，可以接著上一次的結果
    for (const skip of [...exceptions].reverse()) {
      if (skip.kind !== "noRereview" || skip.round_id !== review.roundId)
        continue;
      const shas = passed.get(skip.repo ?? "");
      if (shas?.has(skip.from_sha ?? "") && skip.to_sha) shas.add(skip.to_sha);
    }
    return passed;
  }
  /** 這張卡審過的內容有沒有包含在每個程式庫要上線的 SHA 裡 */
  async function checksFor(
    card: Card,
    batch: Content,
    ctx: Scope,
    known: { review?: Review | null; exceptions?: CardException[] } = {},
  ) {
    const cardId = cardKey(card);
    const [review, repos, exceptions] = await Promise.all([
      known.review === undefined ? reviewOf(card, ctx) : known.review,
      reposOf(card.project),
      known.exceptions || except(card.seq),
    ]);
    const passed = await reviewedShas(card, review, repos, exceptions);
    return batch.repositories.map(({ repo, sha }) => {
      const proof = batch.comparisons.find(
        (item) => item.cardId === cardId && item.repo === repo,
      );
      return {
        cardId,
        repo,
        repoName:
          repos.find((item) => isRepo(item, repo))?.name ||
          repo.split("/").filter(Boolean).at(-1),
        sha,
        ...(proof ? { proof } : {}),
        state: !proof
          ? "missing"
          : passed.get(repo)?.has(proof.fromSha) &&
              proof.relation !== "different"
            ? "passed"
            : "mismatch",
      };
    });
  }
  async function batchDetails(row: Batch, ctx: Scope) {
    const batch = batchView(row);
    const checks = await Promise.all(
      batch.cards.map(async (cardId) => {
        const card = await cardIn(row.project, cardId);
        return card
          ? checksFor(card, batch, ctx)
          : batch.repositories.map(({ repo, sha }) => ({
              cardId,
              repo,
              sha,
              state: "mismatch",
            }));
      }),
    );
    return { ...batch, reviewChecks: checks.flat() };
  }

  async function saveException(
    card: Card,
    me: Person,
    logged: string,
    exception: Pick<CardException, "kind" | "reason" | "details"> &
      Partial<CardException>,
  ) {
    const at = nowIso();
    await orm
      .insert(card_exceptions)
      .values({ ...exception, card_seq: card.seq, by_id: me.id, at });
    await orm.insert(card_log).values({
      card_seq: card.seq,
      at,
      by_id: me.id,
      via: "API",
      text: `${logged}：${exception.reason}`,
    });
  }

  const BATCHES = "/api/projects/:id/batches";
  const routes = new Hono<ApiEnv>()
    .post(BATCHES, async (c) => {
      const me = c.get("me");
      const project = memberProject(c);
      const { content, cards: list } = await normalize(
        project,
        await readJson(c.req.raw),
      );
      await assertCanChange(c, project, list);
      const at = nowIso();
      const first = {
        version: 1,
        status: "open",
        content: JSON.stringify(content),
      };
      const [row] = await orm
        .insert(batches)
        .values({
          ...first,
          id: randId("bat"),
          project,
          created_by: me.id,
          created_at: at,
          updated_by: me.id,
          updated_at: at,
        })
        .returning();
      await orm
        .insert(batch_versions)
        .values({ ...first, batch_id: row.id, by_id: me.id, at });
      return c.json(await batchDetails(row, c.get("ctx")));
    })
    .get(BATCHES, async (c) => {
      const rows = await orm
        .select()
        .from(batches)
        .where(eq(batches.project, memberProject(c)))
        .orderBy(...newestFirst);
      return c.json({ items: rows.map(batchView) });
    })
    .get(`${BATCHES}/:batchId`, async (c) => {
      const row = await projectBatch(c);
      const batch = await batchDetails(row, c.get("ctx"));
      const versions = await orm
        .select()
        .from(batch_versions)
        .where(eq(batch_versions.batch_id, row.id))
        .orderBy(desc(batch_versions.version));
      return c.json({
        ...batch,
        versions: versions.map((old) => ({
          version: old.version,
          status: old.status,
          ...contentOf(old),
          by: old.by_id,
          at: old.at,
        })),
      });
    })
    .patch(`${BATCHES}/:batchId`, async (c) => {
      const me = c.get("me");
      const row = await projectBatch(c);
      const body = await readJson(c.req.raw);
      if (body.baseVersion !== row.version) throw batchChanged();
      if (row.status !== "open")
        throw new ApiError(409, "BATCH_CLOSED", "批次已結束");
      const old = contentOf(row);
      const { content, cards: list } = await normalize(row.project, {
        ...old,
        ...body,
      });
      // 拿掉的卡也要有權限
      const removed = await Promise.all(
        old.cards
          .filter((id) => !content.cards.includes(id))
          .map((id) => cardIn(row.project, id)),
      );
      await assertCanChange(c, row.project, [
        ...list,
        ...removed.filter((card) => card !== null),
      ]);
      const status = body.status ?? row.status;
      if (!isOneOf(STATUSES, status)) throw invalid("批次狀態不符");
      const next = { status, content: JSON.stringify(content) };
      if (next.content === row.content && status === row.status)
        return c.json(await batchDetails(row, c.get("ctx")));
      const version = row.version + 1;
      const at = nowIso();
      const [changed] = await orm
        .update(batches)
        .set({ ...next, version, updated_by: me.id, updated_at: at })
        .where(and(eq(batches.id, row.id), eq(batches.version, row.version)))
        .returning();
      if (!changed) throw batchChanged();
      await orm
        .insert(batch_versions)
        .values({ ...next, version, batch_id: row.id, by_id: me.id, at });
      return c.json(await batchDetails(changed, c.get("ctx")));
    })
    .post("/api/cards/:id/emergency", async (c) => {
      const me = c.get("me");
      const card = await visibleCard(c);
      await assertWritable(me, card.project);
      if (!(await isManager(c.get("ctx"), me, card.project)))
        throw denied("只有專案負責人能切換緊急流程");
      const body = await readJson(c.req.raw);
      const reason = reasonOf(body);
      const { on } = body;
      if (typeof on !== "boolean") throw invalid("on 需為布林值");
      const definition = await workflowFor(card.project);
      const flow = (emergency: boolean): Flow | null | undefined =>
        definition && selectWorkflow(definition, card.type, emergency);
      const urgent = flow(true);
      if (on && !urgent)
        throw new ApiError(409, "NO_EMERGENCY_FLOW", "專案沒有適用的緊急流程");
      const keyOf = (step: Step) =>
        step.action === "custom" ? step.name : step.action;
      const kept = new Set(urgent?.steps.map(keyOf));
      const skipped = on
        ? (flow(false)?.steps ?? [])
            .filter((step) => !kept.has(keyOf(step)))
            .map((step) => step.name)
        : [];
      await saveException(card, me, on ? "緊急切換" : "解除緊急切換", {
        kind: "emergency",
        reason,
        details: JSON.stringify({ on, skipped }),
      });
      return c.json({ on, skipped });
    })
    .post("/api/cards/:id/review/no-rereview", async (c) => {
      const me = c.get("me");
      const card = await visibleCard(c);
      await assertWritable(me, card.project);
      const body = await readJson(c.req.raw);
      const reason = reasonOf(body);
      const { fromSha, toSha } = body;
      if (!isSha(fromSha) || !isSha(toSha) || fromSha === toSha)
        throw invalid("請填不同的原始與新 40 碼 SHA");
      const [review, repos, exceptions] = await Promise.all([
        reviewOf(card, c.get("ctx")),
        reposOf(card.project),
        except(card.seq),
      ]);
      const repo = repoUrl(repos, body.repo);
      if (!repo) throw invalid("請指定專案程式庫");
      const passedByMe =
        review?.state === "passed" &&
        (review.passed?.by?.participantId === me.id ||
          review.reviewers?.some(
            ({ participantId, result }) =>
              participantId === me.id && result === "pass",
          ));
      if (!passedByMe) throw denied("只有上次審查通過的審查者能記不用重審");
      const passed = await reviewedShas(card, review, repos, exceptions);
      if (!passed.get(repo)?.has(fromSha))
        throw new ApiError(
          409,
          "REVIEW_SHA_MISMATCH",
          "原 SHA 未在此程式庫通過審查",
        );
      await saveException(card, me, "不用重審", {
        kind: "noRereview",
        reason,
        details: "{}",
        repo,
        from_sha: fromSha,
        to_sha: toSha,
        round_id: review.roundId || null,
      });
      return c.json({ repo, fromSha, toSha, reason });
    });

  // ---------- approvals.js、flow-v2-cards.js 用 ----------
  /** 卡片流程要顯示的例外和所在的批次；已經查過的審查和例外可以傳進來 */
  async function workflowMetadata(
    card: Card,
    ctx: Scope,
    known: { review?: Review | null; exceptions?: CardException[] } = {},
  ) {
    const exceptions = known.exceptions || (await except(card.seq));
    const people: People = exceptions.length ? await peopleMap(ctx) : new Map();
    const rows = await orm
      .select()
      .from(batches)
      .where(
        and(eq(batches.project, card.project), ne(batches.status, "cancelled")),
      )
      .orderBy(...newestFirst);
    const key = cardKey(card);
    const batch = rows.map(batchView).find((item) => item.cards.includes(key));
    return {
      ...(exceptions.length
        ? {
            exceptions: exceptions.map((e) => ({
              kind: e.kind,
              reason: e.reason,
              at: e.at,
              by: {
                participantId: e.by_id,
                name: people.get(e.by_id)?.name || "?",
              },
              ...(e.kind === "emergency"
                ? JSON.parse(e.details)
                : { repo: e.repo, fromSha: e.from_sha, toSha: e.to_sha }),
            })),
          }
        : {}),
      ...(batch
        ? {
            batch: {
              id: batch.id,
              version: batch.version,
              status: batch.status,
              reviewChecks: await checksFor(card, batch, ctx, {
                review: known.review,
                exceptions,
              }),
            },
          }
        : {}),
    };
  }
  /** 這些訊息引用的批次：批次 id → 批次 */
  async function batchRows(messages: { text: string | null }[]) {
    const ids = [
      ...new Set(
        messages.flatMap(({ text }) => batchReference(text)?.id ?? []),
      ),
    ];
    const rows = ids.length
      ? await orm.select().from(batches).where(anyOf(batches.id, ids))
      : [];
    return new Map(rows.map((row) => [row.id, row]));
  }
  /** 訊息引用的批次還算不算數：版本要是最新的，請人同意的程式庫和 SHA 要跟批次完全一樣。沒引用回 null */
  function approvalState(
    text: string | null,
    project: string,
    rows: Map<string, Batch>,
    items: AskedItem[],
  ) {
    const reference = batchReference(text);
    if (!reference) return null;
    const row = rows.get(reference.id ?? "");
    if (row?.project !== project) return { ...reference, valid: false };
    const batch = batchView(row);
    const matches = (action: string) => {
      const targets = batch.repositories.filter(
        ({ repo }) =>
          action !== "migrate" ||
          batch.migrations.some((migration) => migration.repo === repo),
      );
      const asked = items.filter((item) => item.action === action);
      return (
        batch.actions.includes(action) &&
        targets.length === asked.length &&
        targets.every(({ repo, sha }) =>
          asked.some(
            (item) => isRepo({ url: repo }, item.repo) && item.sha === sha,
          ),
        )
      );
    };
    const valid =
      batch.version === reference.version &&
      batch.status !== "cancelled" &&
      items.every(({ action }) => !ACTIONS.includes(action) || matches(action));
    return { ...reference, valid, currentVersion: batch.version };
  }

  return {
    routes,
    except,
    flowFor,
    workflowMetadata,
    batchRows,
    approvalState,
    hasReference: (text: string | null) => !!batchReference(text),
  };
}
