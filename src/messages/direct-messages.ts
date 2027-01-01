// 私訊：人和自己名下的 AI，只有這兩方看得到。不進群組訊息、團隊狀態和卡片紀錄。
// AI 的頭像、角色提案也放在私訊裡，內文開頭寫提案編號
import { and, asc, eq, gt, inArray, max } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Db,
  type People,
  type Person,
  type ReadJson,
  type RequestScope,
} from "../api.ts";
import { asStatement, type Orm } from "../db/client.ts";
import { dms, notifications, participants } from "../db/schema.ts";

const MAX_TEXT = 2000;
const MAX_REQUEST_ID = 128;
const MAX_PREVIEW = 80;
const REASONS = '["dm"]'; // notifications.reasons

type DirectMessage = typeof dms.$inferSelect;
/** 對話的兩方 */
export interface Pair {
  human: Person;
  ai: Person;
}
/** 放在私訊裡、等人決定的提案 */
export interface ProposalKind {
  /** 放在訊息的哪個欄位 */
  field: string;
  /** 私訊清單顯示的字 */
  labels: { pending: string; closed: string };
  /** 內文裡的提案編號；不是這種提案是 undefined */
  idIn(text: string): string | undefined;
  read(
    ctx: RequestScope,
    me: Person,
    ids: string[],
  ): Promise<Map<string, { status: string }>>;
}
interface Deps {
  orm: Orm;
  /** 私訊和通知要一起存；不一定在請求的交易裡 */
  db: Db;
  readJson: ReadJson;
  randId(prefix: string): string;
  nowIso(): string;
  requireHuman(me: Person): void;
  parseLimit(url: URL, standard: number, max: number): number;
  assertNoSecret(text: string): Promise<void>;
  workspaceOf(person: Person): string;
  /** 換成在這個工作區的身分 */
  inWorkspace(person: Person, workspace: string): Promise<Person>;
  peopleMap(ctx: RequestScope, needed?: string[]): Promise<People>;
  projectsOf(person: Person): string[];
  /** 各專案有沒有開放私訊 */
  readSwitches(): Promise<Record<string, { on: boolean } | undefined>>;
  /** 唯讀的人和他的 AI 不能私訊 */
  assertNotReadOnly(
    me: Person,
    human: Person,
    project: string | null,
  ): Promise<void>;
  /** 視窗停止前 AI 的收尾回報，私訊沒開放也收。isSent：已經送出，記下來 */
  isWrapUp(me: Person, text: string, isSent?: boolean): Promise<boolean>;
  proposals: ProposalKind[];
  /** 叫醒 AI */
  ring(
    ids: string[],
    at: string,
    about: { workspace: string; isDirect: true },
  ): void;
  /** 推給正開著網頁的人 */
  showLive(ids: string[], id: string, workspace: string): void;
}

export function directMessages({
  orm,
  db,
  readJson,
  randId,
  nowIso,
  requireHuman,
  parseLimit,
  assertNoSecret,
  workspaceOf,
  inWorkspace,
  peopleMap,
  projectsOf,
  readSwitches,
  assertNotReadOnly,
  isWrapUp,
  proposals,
  ring,
  showLive,
}: Deps) {
  /** 人要指定自己名下的 AI；AI 一律跟所屬的人，帶的 aiId 不看 */
  async function pairOf(
    ctx: RequestScope,
    me: Person,
    aiId?: unknown,
  ): Promise<Pair> {
    const otherId = String((me.kind === "human" ? aiId : me.owner_id) || "");
    const people = await peopleMap(ctx, otherId ? [otherId] : []);
    const other = people.get(otherId);
    if (me.kind === "human") {
      if (
        other?.kind !== "ai" ||
        other.owner_id !== me.id ||
        other.status !== "active" ||
        workspaceOf(other) !== workspaceOf(me)
      )
        throw new ApiError(403, "DM_NOT_YOUR_AI", "只能私訊自己名下的 AI。");
      return { human: me, ai: other };
    }
    if (me.kind !== "ai")
      throw new ApiError(403, "FORBIDDEN", "只有人類與 AI 能私訊。");
    if (other?.status !== "active")
      throw new ApiError(404, "NOT_FOUND", "找不到所屬人類。");
    return { human: await inWorkspace(other, workspaceOf(me)), ai: me };
  }
  /** 兩方都在、而且開放私訊的專案 */
  async function openProjects({ human, ai }: Pair) {
    const switches = await readSwitches();
    return projectsOf(ai).filter(
      (project) => projectsOf(human).includes(project) && switches[project]?.on,
    );
  }
  const between = ({ human, ai }: Pair) =>
    and(eq(dms.human_id, human.id), eq(dms.ai_id, ai.id));
  const messageView = (message: DirectMessage, people: People) => ({
    dmId: message.id,
    seq: message.seq,
    from: {
      participantId: message.from_id,
      name:
        message.from_id === "system"
          ? "平台通知"
          : people.get(message.from_id)?.name || "?",
    },
    text: message.text,
    project: message.project || null,
    createdAt: message.created_at,
  });
  /** 這些內文裡的提案：內文 → 哪一種、內容 */
  async function readProposals(ctx: RequestScope, me: Person, texts: string[]) {
    const found = new Map<
      string,
      { kind: ProposalKind; proposal?: { status: string } }
    >();
    for (const kind of proposals) {
      const ids = new Map(
        texts.flatMap((text) => {
          const id = kind.idIn(text);
          return id ? [[text, id] as const] : [];
        }),
      );
      if (!ids.size) continue;
      const list = await kind.read(ctx, me, [...ids.values()]);
      for (const [text, id] of ids)
        found.set(text, { kind, proposal: list.get(id) });
    }
    return found;
  }

  /** 寫一則私訊，並通知對方。from 可以是平台（system） */
  async function write({
    human,
    ai,
    from,
    text,
    project,
    requestId,
  }: Pair & {
    from: string;
    text: string;
    project: string | null;
    requestId: string;
  }) {
    const id = randId("dm");
    const at = nowIso();
    const to = from === human.id ? ai.id : human.id;
    await db.batch([
      asStatement(
        orm.insert(dms).values({
          id,
          human_id: human.id,
          ai_id: ai.id,
          from_id: from,
          text,
          project,
          request_id: requestId,
          created_at: at,
        }),
      ),
      asStatement(
        orm.insert(notifications).values({
          id: randId("notif"),
          recipient_id: to,
          message_id: id,
          reasons: REASONS,
          created_at: at,
        }),
      ),
    ]);
    const workspace = workspaceOf(ai);
    if (to === ai.id) ring([ai.id], at, { workspace, isDirect: true });
    showLive([human.id, ai.id], id, workspace);
    return id;
  }

  /** 同一個 requestId 送過的私訊 */
  async function findBy(fromId: string, requestId: string) {
    const [sent] = await orm
      .select()
      .from(dms)
      .where(and(eq(dms.from_id, fromId), eq(dms.request_id, requestId)));
    return sent as DirectMessage | undefined;
  }
  const findSent = (from: Person, requestId: string) =>
    findBy(from.id, requestId);
  /** 平台發的 */
  const findNotice = (requestId: string) => findBy("system", requestId);

  const routes = new Hono<ApiEnv>()
    // 每個 AI 的最後一則
    .get("/api/dm/summary", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const newest = orm
        .select({ seq: max(dms.seq) })
        .from(dms)
        .where(eq(dms.human_id, me.id))
        .groupBy(dms.ai_id);
      const mine = orm
        .select({ id: participants.id })
        .from(participants)
        .where(eq(participants.workspace_id, workspaceOf(me)));
      const rows = await orm
        .select()
        .from(dms)
        .where(and(inArray(dms.ai_id, mine), inArray(dms.seq, newest)))
        .orderBy(asc(dms.seq));
      const found = await readProposals(
        c.get("ctx"),
        me,
        rows.map(({ text }) => text),
      );
      return c.json({
        items: rows.map((row) => {
          const about = found.get(row.text);
          const isPending = about?.proposal?.status === "pending";
          const label = about?.kind.labels[isPending ? "pending" : "closed"];
          return {
            aiId: row.ai_id,
            fromMe: row.from_id === me.id,
            fromSystem: row.from_id === "system",
            text: label ?? row.text.slice(0, MAX_PREVIEW),
            proposalPending: isPending && about?.kind.field === "proposal",
            createdAt: row.created_at,
            seq: row.seq,
          };
        }),
      });
    })
    .get("/api/dm", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const url = new URL(c.req.url);
      const pair = await pairOf(ctx, me, url.searchParams.get("aiId"));
      const after = Number(url.searchParams.get("after")) || 0;
      const limit = parseLimit(url, 50, 100);
      const rows = await orm
        .select()
        .from(dms)
        .where(and(between(pair), gt(dms.seq, after)))
        .orderBy(asc(dms.seq))
        .limit(limit + 1);
      const page = rows.slice(0, limit);
      const people = await peopleMap(ctx);
      // 人打開對話就是讀了；AI 自己確認
      if (me.kind === "human")
        await orm
          .update(notifications)
          .set({ status: "acked", acked_at: nowIso() })
          .where(
            and(
              eq(notifications.recipient_id, me.id),
              eq(notifications.status, "pending"),
              eq(notifications.reasons, REASONS),
              inArray(
                notifications.message_id,
                orm.select({ id: dms.id }).from(dms).where(between(pair)),
              ),
            ),
          );
      const canSend = (await openProjects(pair)).length > 0;
      const found = await readProposals(
        ctx,
        me,
        page.map(({ text }) => text),
      );
      return c.json({
        items: page.map((row) => {
          const about = found.get(row.text);
          return {
            ...messageView(row, people),
            ...(about?.proposal ? { [about.kind.field]: about.proposal } : {}),
          };
        }),
        nextAfter: page.at(-1)?.seq ?? after,
        hasMore: rows.length > limit,
        canSend,
        ...(canSend
          ? {}
          : {
              reason: "這個專案沒有開放私訊，舊的私訊還看得到，但不能再送。",
            }),
      });
    })
    .post("/api/dm", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const body = await readJson(c.req.raw);
      const pair = await pairOf(ctx, me, body.aiId);
      const { human, ai } = pair;
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!text || text.length > MAX_TEXT)
        throw invalid(`text 需為 1～${MAX_TEXT} 字`);
      await assertNoSecret(text);
      const requestId =
        typeof body.requestId === "string" ? body.requestId.trim() : "";
      if (!requestId || requestId.length > MAX_REQUEST_ID)
        throw invalid("requestId 為必填，長度 1～128");
      const people = await peopleMap(ctx);
      const sent = await findSent(me, requestId);
      if (sent) {
        if (
          sent.text !== text ||
          sent.human_id !== human.id ||
          sent.ai_id !== ai.id
        )
          throw new ApiError(
            409,
            "IDEMPOTENCY_CONFLICT",
            "相同 requestId 已用於不同內容",
          );
        return c.json(messageView(sent, people));
      }
      const open = await openProjects(pair);
      const isWrapping = await isWrapUp(me, text);
      if (!open.length && !isWrapping)
        throw new ApiError(
          403,
          "DM_DISABLED",
          "這個專案沒有開放私訊（專案設定由管理員或 leader 開啟）；舊的私訊還看得到，但不能再送。",
        );
      const project =
        open.find((id) => id === body.project) ??
        open[0] ??
        projectsOf(ai)[0] ??
        null;
      await assertNotReadOnly(me, human, project);
      const id = await write({
        ...pair,
        from: me.id,
        text,
        project,
        requestId,
      });
      if (isWrapping) await isWrapUp(me, text, true);
      const [saved] = await orm.select().from(dms).where(eq(dms.id, id));
      return c.json(messageView(saved, people), 201);
    });
  return { routes, pairOf, openProjects, write, findSent, findNotice };
}
export type DirectMessages = ReturnType<typeof directMessages>;
