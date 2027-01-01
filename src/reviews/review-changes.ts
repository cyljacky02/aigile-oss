// 審查看的程式差異：從 Git 主機抓的、作者本機補傳的、只上傳不送審的，還有舊的 diff 檔。
// 清單存 review_change_sets；逐行內容存 review_change_parts，30 天後過期
import { and, asc, eq, gt, like } from "drizzle-orm";
import { Hono, type Context } from "hono";
import * as z from "zod";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Db,
  type People,
  type Person,
} from "../api.ts";
import { markDbFromFiles } from "../cards/card-db.ts";
import type { Orm } from "../db/client.ts";
import {
  card_reviews,
  cards,
  docs,
  review_change_parts as parts,
  review_change_sets as sets,
} from "../db/schema.ts";
import type { DocStorage } from "../knowledge/kb-index.ts";
import { outsideTransaction } from "../request-transaction.ts";
import { localSnapshot } from "./review-local.ts";
import { fetchReviewChanges } from "./review-manifest.ts";
import {
  areConfigured,
  canonicalRepo,
  packDetails,
  readModel,
  shortVersion,
  unpackDetails,
  VERSION,
  type CardRules,
  type RepoConfig,
  type RequestDetails,
  type ReviewConfig,
  type Round,
} from "./review-rules.ts";

export const DECLARATION = "這是本專案自己的程式差異，不含密鑰與客戶個資";
/** 讀不到的原因 */
export const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
const MAX_DIFF_BYTES = 2 * 1048576;
const MAX_BODY_BYTES = 3 * 1024 * 1024;
const MAX_PART_BYTES = 64_000;
const KEEP_MS = 30 * 86400_000;
const ATTACH_MS = 10 * 60_000; // 送審後多久內可以補傳
const UPLOAD = "up_"; // 只上傳的那種，代號的開頭

type Card = typeof cards.$inferSelect;
type Scope = Partial<ApiEnv["Variables"]["ctx"]>;
interface ChangedFile {
  name: string;
  origin?: string;
  added: number;
  removed: number;
  lines?: string[];
}
interface Manifest {
  version: string;
  files: ChangedFile[];
  repositories?: { origin?: string; url?: string; fingerprint?: string }[];
  byteLimit?: boolean;
  contentAllowed?: boolean;
  expiresAt?: number;
  contentExpired?: boolean;
  upload?: boolean;
  uploadedBy?: string;
  uploadedAt?: string;
  note?: string;
}
/** 差異的清單和逐行內容；index＝files 的第幾個 */
export interface Snapshot {
  manifest: Manifest;
  patches: { index: number; lines: string[] }[];
}

export const totalsOf = (files: ChangedFile[]) => ({
  files: files.length,
  added: files.reduce((sum, { added }) => sum + (added || 0), 0),
  removed: files.reduce((sum, { removed }) => sum + (removed || 0), 0),
});
/** 太長的檔切成幾段存 */
function splitLines(lines: string[]) {
  const encoder = new TextEncoder();
  const chunks: string[][] = [];
  let size = Infinity;
  for (const line of lines) {
    const bytes = encoder.encode(JSON.stringify(line)).length + 1;
    if (size + bytes > MAX_PART_BYTES) {
      chunks.push([]);
      size = 0;
    }
    chunks.at(-1)?.push(line);
    size += bytes;
  }
  return chunks;
}

const Tests = z
  .array(
    z.object({
      name: z
        .string()
        .max(120)
        .refine((name) => name.trim()),
      passed: z.boolean(),
    }),
  )
  .max(100);

/** 讀送審的內容；先看格式，再看身分和專案設定 */
export function readRequest(body: Record<string, unknown>) {
  const version = String(body.version ?? "").trim();
  if (!VERSION.test(version))
    throw invalid("version 需為 40 碼 SHA 或 diff 指紋（7～80 個英數字）");
  if (body.changeManifest !== undefined || body.worktree !== undefined)
    throw invalid("送審只需提供版本，請勿傳工作樹或程式差異");
  if (body.local !== undefined && body.local !== true)
    throw invalid("local 只能是 true");
  const tests = Tests.safeParse(body.tests ?? []);
  if (!tests.success) throw invalid("測試結果格式不符");
  const note = String(body.note ?? "").trim();
  if (!note || note.length > 500)
    throw invalid("note（改了什麼、怎麼驗證）為必填，最多 500 字");
  if (body.isCode !== undefined && typeof body.isCode !== "boolean")
    throw invalid("isCode 需為 true／false");
  const reviewerId = body.reviewerId ?? null;
  if (reviewerId !== null && typeof reviewerId !== "string")
    throw invalid("reviewerId 需為 participantId");
  const branch = String(body.branch ?? "").trim();
  if (branch.length > 100 || /\s/.test(branch))
    throw invalid("branch 最多 100 字、不能有空白");
  return {
    version,
    tests: tests.data,
    note,
    reviewerId,
    branch: branch || null,
    isCode: body.isCode !== false,
    /** 轉接端會附上腳本算的已提交差異 */
    local: body.local === true,
    diffDocId: (body.diffDocId ?? "") === "" ? null : String(body.diffDocId),
    model: readModel(body.model),
  };
}

export interface ChangesDeps {
  orm: Orm;
  db: Db;
  readJson(req: Request, max?: number): Promise<Record<string, unknown>>;
  readBody(
    req: Request,
    max: number,
    message: string,
    code: string,
  ): Promise<Uint8Array>;
  randId(prefix: string): string;
  nowIso(): string;
  sha256(bytes: Uint8Array): Promise<string>;
  peopleMap(ctx: Scope): Promise<People>;
  repoOf(project: string): Promise<RepoConfig | null>;
  /** 程式庫的唯讀金鑰；沒有是空字串 */
  repoKeyOf(project: string, url: unknown): Promise<string>;
  gitFetch?: typeof fetch;
  docStorage?: DocStorage | null;
  /** 記在 file_audit */
  audit(
    action: string,
    me: Person,
    file: typeof docs.$inferSelect & { declared: number },
    extra: { detail: string },
  ): Promise<unknown>;
  /** 重算卡片流程 */
  syncFlow(seq: number, ctx: Scope): Promise<unknown>;
}
/** reviews.ts 給的 */
interface Helpers {
  cardOf(c: Context<ApiEnv>): Promise<Card>;
  keyOf(card: Card): string;
  /** 是專案成員而且不是唯讀 */
  canWrite(me: Person, project: string): boolean;
  isMember(me: Person, project: string): boolean;
  configOf(project: string): Promise<ReviewConfig>;
  rulesOf(card: Card): Promise<CardRules>;
  /** unlisted：流程沒列到的程式庫照這個；沒給就看審查頁的設定 */
  contentAllowed(
    project: string,
    urls?: string[],
    unlisted?: boolean,
  ): Promise<boolean>;
  latestRound(seq: number): Promise<Round>;
  addLog(seq: number, me: Person, at: string, text: string): Promise<void>;
}

export function reviewChanges(
  {
    orm,
    db,
    readJson,
    readBody,
    randId,
    nowIso,
    sha256,
    peopleMap,
    repoOf,
    repoKeyOf,
    gitFetch = fetch,
    docStorage,
    audit,
    syncFlow,
  }: ChangesDeps,
  {
    cardOf,
    keyOf,
    canWrite,
    isMember,
    configOf,
    rulesOf,
    contentAllowed,
    latestRound,
    addLog,
  }: Helpers,
) {
  /** 存一輪的差異；這一輪已經有了回 false */
  async function save(
    card: Card,
    roundId: string,
    version: string,
    { manifest, patches }: Snapshot,
    at: string,
  ) {
    const expires = Date.parse(at) + KEEP_MS;
    const [saved] = await orm
      .insert(sets)
      .values({
        card_seq: card.seq,
        round_id: roundId,
        version,
        manifest: JSON.stringify({ ...manifest, expiresAt: expires }),
      })
      .onConflictDoNothing()
      .returning({ round: sets.round_id });
    if (!saved) return false;
    const rows = patches.flatMap(({ index, lines }) =>
      splitLines(lines).map((chunk, part) => ({
        card_seq: card.seq,
        round_id: roundId,
        file_index: index,
        part,
        lines: JSON.stringify(chunk),
        expires_at: expires,
      })),
    );
    for (let i = 0; i < rows.length; i += 500)
      await orm.insert(parts).values(rows.slice(i, i + 500));
    return true;
  }
  /** 差異改到遷移檔就勾「有動資料庫」，再重算這張卡和受影響的母卡 */
  async function filesChanged(
    card: Card,
    files: ChangedFile[],
    me: Person,
    at: string,
    ctx: Scope,
  ) {
    const mark = await markDbFromFiles(
      orm,
      card,
      keyOf(card),
      files,
      me.id,
      at,
    );
    if (mark.stmts.length) await db.batch(mark.stmts);
    for (const seq of [card.seq, ...mark.seqs]) await syncFlow(seq, ctx);
  }
  const uploadOff = (message: string) =>
    new ApiError(403, "DIFF_UPLOAD_OFF", message);

  /** 這一輪的程式差異：從 Git 主機抓，或說好由本機補傳（fallback）。抓不到不擋送審，原因寫在 issue */
  async function forRequest(
    card: Card,
    body: Record<string, unknown>,
    { version, isCode, local, diffDocId }: ReturnType<typeof readRequest>,
    { localFallback, diffUpload }: ReviewConfig,
  ) {
    const { project } = card;
    const config = await repoOf(project);
    const { repo: name, origin, origins } = body;
    const selected =
      name === undefined
        ? (config?.items.find(({ url }) => canonicalRepo(url) === origin) ??
          config)
        : config?.items.find((item) => item.name === name);
    if (name !== undefined && !selected)
      throw invalid("找不到指定的程式庫名稱");
    let fetched: Snapshot | null = null;
    let issue: string | null = null;
    let fallback: RequestDetails["fallback"] = null;
    if (!isCode) return { selected, fetched, issue, fallback };
    try {
      if (!selected?.url) throw new Error("這個專案沒有設定程式庫");
      if (
        origin !== undefined &&
        (!origin || canonicalRepo(selected.url) !== origin)
      )
        throw new Error(
          "本機 origin 與專案程式庫無法核對，請檢查工作樹與程式庫設定",
        );
      const allowed = areConfigured(config, origins);
      if (local) {
        // 不去主機抓：等轉接端附上腳本算的差異（「送審可以上傳 diff」開著＝同意附上）
        if (!allowed)
          throw new Error(
            "送審工作樹的 origin 不在專案的程式庫設定裡，請檢查程式庫網址",
          );
        fallback = (await contentAllowed(project, origins, diffUpload))
          ? "content"
          : localFallback
            ? "summary"
            : null;
        if (!fallback)
          throw new Error(
            "這個專案沒有開「送審可以上傳 diff」，這輪沒有附上差異",
          );
      } else {
        const allowContent = await contentAllowed(
          project,
          [selected.url],
          diffUpload,
        );
        if (localFallback && allowed)
          fallback = allowContent ? "content" : "summary";
        const token = await repoKeyOf(project, selected.url); // 有讀取金鑰就帶
        fetched = await outsideTransaction(() =>
          fetchReviewChanges(selected, version, {
            allowContent,
            token,
            fetchImpl: gitFetch,
          }),
        );
        fallback = null;
      }
    } catch (error) {
      issue = messageOf(error);
    }
    if (!fetched && !fallback && !diffDocId)
      issue = `${issue ? issue + "。" : ""}這輪沒有附上差異：請用 MCP 送審帶 repos，或跑 node .aigile/watcher/aigile-review.mjs`;
    return { selected, fetched, issue, fallback };
  }

  const routes = new Hono<ApiEnv>()
    // 本機補傳：Git 主機抓不到，或送審時說好由本機附上的
    .post("/api/cards/:id/review-changes/:roundId", async (c) => {
      const me = c.get("me");
      const card = await cardOf(c);
      if (!canWrite(me, card.project))
        throw new ApiError(403, "FORBIDDEN", "沒有送審權限");
      const changed = () =>
        new ApiError(409, "ROUND_CHANGED", "這一輪目前不能補傳");
      const { request, id, passes, changes, voided } = await latestRound(
        card.seq,
      );
      if (
        !request ||
        !id ||
        id !== c.req.param("roundId") ||
        request.actor_id !== me.id ||
        passes.length ||
        changes ||
        voided ||
        Date.now() - Date.parse(request.at) > ATTACH_MS
      )
        throw changed();
      const details = unpackDetails(request.comment);
      const { fallback, origins, local } = details;
      const { localFallback, diffUpload } = await rulesOf(card);
      const content = await contentAllowed(card.project, origins, diffUpload);
      if (
        !(localFallback || (local && content)) ||
        !fallback ||
        !areConfigured(await repoOf(card.project), origins)
      )
        throw new ApiError(403, "FALLBACK_OFF", "專案沒有允許這次補傳");
      const snapshot: Snapshot = localSnapshot(
        await readJson(c.req.raw, MAX_BODY_BYTES),
        request.version,
        origins,
        fallback === "content" && content,
        invalid,
      );
      if (!(await save(card, id, request.version, snapshot, request.at)))
        throw changed();
      const { files, repositories = [] } = snapshot.manifest;
      // 留著 local：看得出這一輪是本機附的
      await orm
        .update(card_reviews)
        .set({
          comment: packDetails({
            ...JSON.parse(request.comment.slice(1)),
            fetchIssue: null,
            fallback: null,
            summary: {
              repositories: repositories.map((repo) => ({
                ...repo,
                ...totalsOf(
                  files.filter(({ origin }) => origin === repo.origin),
                ),
              })),
              ...totalsOf(files),
            },
          }),
        })
        .where(
          and(
            eq(card_reviews.card_seq, card.seq),
            eq(card_reviews.message_id, id),
            eq(card_reviews.ev, "request"),
          ),
        );
      await filesChanged(card, files, me, nowIso(), {});
      return c.json({ source: "local", version: request.version });
    })
    .get("/api/cards/:id/review-changes/:roundId", async (c) => {
      const card = await cardOf(c);
      if (!isMember(c.get("me"), card.project))
        throw new ApiError(
          403,
          "FORBIDDEN",
          "Only project members can view changes",
        );
      const roundId = c.req.param("roundId");
      const [row] = await orm
        .select({ manifest: sets.manifest })
        .from(sets)
        .where(and(eq(sets.card_seq, card.seq), eq(sets.round_id, roundId)));
      if (!row) return c.json({ manifest: null });
      const manifest: Manifest = JSON.parse(row.manifest);
      manifest.contentExpired =
        Number.isFinite(manifest.expiresAt) &&
        Number(manifest.expiresAt) <= Date.now();
      const urls = (manifest.repositories ?? []).flatMap(
        ({ url }) => url || [],
      );
      if (!(await contentAllowed(card.project, urls)))
        manifest.contentAllowed = false;
      if (manifest.contentExpired || manifest.contentAllowed === false)
        return c.json({ manifest });
      const rows = await orm
        .select({ file: parts.file_index, lines: parts.lines })
        .from(parts)
        .where(
          and(
            eq(parts.card_seq, card.seq),
            eq(parts.round_id, roundId),
            gt(parts.expires_at, Date.now()),
          ),
        )
        .orderBy(asc(parts.file_index), asc(parts.part));
      for (const row of rows) {
        const file = manifest.files[row.file];
        if (file) (file.lines ??= []).push(...JSON.parse(row.lines));
      }
      return c.json({ manifest });
    })
    // 只上傳比較、不送審：不挑審查者、不發訊息、不叫醒任何人，也不算送審或通過。流程「比較已上傳」照這版打勾
    // 兩段：先不帶 files 問這個專案能附什麼（content 逐行／summary 檔名與行數），腳本照這個算好再帶 files 送；第二段照現在的設定重驗
    .post("/api/cards/:id/change-upload", async (c) => {
      const me = c.get("me");
      const card = await cardOf(c);
      if (!canWrite(me, card.project))
        throw new ApiError(
          403,
          "FORBIDDEN",
          "你不在這個專案或是唯讀，不能上傳比較。",
        );
      const body = await readJson(c.req.raw, MAX_BODY_BYTES);
      const version = String(body.version ?? "").trim();
      if (!VERSION.test(version))
        throw invalid("version 需為 40 碼 SHA 或兩庫的指紋");
      const note = String(body.note ?? "").trim();
      if (note.length > 500) throw invalid("note 最多 500 字");
      const { origins } = body;
      if (!areConfigured(await repoOf(card.project), origins))
        throw invalid(
          "工作樹的 origin 不在專案的程式庫設定裡，請檢查程式庫網址",
        );
      const { localFallback } = await configOf(card.project);
      const mode = (await contentAllowed(card.project, origins))
        ? "content"
        : localFallback
          ? "summary"
          : null;
      if (!mode)
        throw uploadOff("這個專案沒有開「送審可以上傳 diff」，不能上傳比較。");
      const cardId = keyOf(card);
      if (body.files === undefined) return c.json({ cardId, version, mode });
      const { manifest, patches }: Snapshot = localSnapshot(
        body,
        version,
        origins,
        mode === "content",
        invalid,
      );
      const at = nowIso();
      const roundId = randId("up");
      const about = {
        upload: true,
        uploadedBy: me.id,
        uploadedAt: at,
        ...(note ? { note } : {}),
      };
      await save(
        card,
        roundId,
        version,
        { manifest: { ...manifest, ...about }, patches },
        at,
      );
      const totals = totalsOf(manifest.files);
      await addLog(
        card.seq,
        me,
        at,
        `${me.name} 上傳比較 ${shortVersion(version)}（${totals.files} 檔 +${totals.added}／−${totals.removed}，只上傳、沒有送審）${note ? "：" + note : ""}`,
      );
      await filesChanged(card, manifest.files, me, at, c.get("ctx")); // 上一步的比較補上了，後面可能不再缺件
      return c.json(
        {
          cardId,
          version,
          roundId,
          mode,
          ...totals,
          ...(manifest.byteLimit
            ? { warnings: ["差異超過 2 MB，部分檔案只附檔名與行數"] }
            : {}),
        },
        201,
      );
    })
    // 送審附 diff：存專案文件、不過期。只有這個入口用「本專案自己的程式差異」聲明，其他上傳照舊不收程式碼
    .post("/api/cards/:id/review-diff", async (c) => {
      const me = c.get("me");
      const card = await cardOf(c);
      if (!canWrite(me, card.project))
        throw new ApiError(
          403,
          "FORBIDDEN",
          "你不在這個專案或是唯讀，不能送審。",
        );
      if (!(await contentAllowed(card.project)))
        throw uploadOff(
          "這個專案沒有開「送審可以上傳 diff」；請只附版本與分支，審查者自己到 git 看。",
        );
      const query = new URL(c.req.url).searchParams;
      if (query.get("declared") !== "review-diff")
        throw invalid(
          `上傳 diff 前要聲明「${DECLARATION}」（declared=review-diff）`,
        );
      if (!docStorage)
        throw new ApiError(
          503,
          "DOCS_OFF",
          "這個站沒有開專案文件區，不能上傳 diff。",
        );
      const bytes = await readBody(
        c.req.raw,
        MAX_DIFF_BYTES,
        `diff 超過 ${MAX_DIFF_BYTES / 1048576} MB 上限`,
        "FILE_TOO_LARGE",
      );
      if (!bytes.length) throw invalid("diff 是空的");
      const cardId = keyOf(card);
      const version =
        String(query.get("version") || "")
          .replace(/[^0-9A-Za-z._-]/g, "")
          .slice(0, 12) || "diff";
      const id = randId("doc");
      const at = nowIso();
      const name = `${cardId}-${version}.diff.txt`;
      const mime = "text/plain";
      await outsideTransaction(() =>
        docStorage.put(`docs/${id}`, bytes, { mime, name }),
      );
      const [doc] = await orm
        .insert(docs)
        .values({
          id,
          project: card.project,
          name,
          ext: "txt",
          mime,
          size: bytes.length,
          sha256: await sha256(bytes),
          uploader_id: me.id,
          created_at: at,
          updated_at: at,
        })
        .returning();
      await audit(
        "upload",
        me,
        { ...doc, declared: 1 },
        { detail: `送審 diff（${cardId}，聲明：${DECLARATION}）` },
      );
      return c.json({ docId: id, name, size: bytes.length }, 201);
    });

  /** 卡上只上傳（沒送審）的比較，新的在前；網頁「程式變更」與流程「比較已上傳」用 */
  async function uploadsOf(card: Card, ctx: Scope) {
    const rows = await orm
      .select()
      .from(sets)
      .where(
        and(
          eq(sets.card_seq, card.seq),
          like(sets.round_id, `${UPLOAD.replace("_", "\\_")}%`),
        ),
      );
    if (!rows.length) return [];
    const people = await peopleMap(ctx);
    return rows
      .map((row) => {
        const manifest: Manifest = JSON.parse(row.manifest);
        const { uploadedBy, note } = manifest;
        return {
          roundId: row.round_id,
          version: row.version,
          at: manifest.uploadedAt || "",
          by: uploadedBy
            ? {
                participantId: uploadedBy,
                name: people.get(uploadedBy)?.name || "?",
              }
            : null,
          ...(note ? { note } : {}),
          ...(manifest.contentAllowed === false ? { summaryOnly: true } : {}),
          repositories: manifest.repositories?.length || 1,
          ...totalsOf(manifest.files),
        };
      })
      .sort((a, b) => b.at.localeCompare(a.at));
  }
  return { routes, save, filesChanged, forRequest, uploadsOf };
}
