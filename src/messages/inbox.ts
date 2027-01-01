// 收件匣：所有等我回答、核准、驗收的事，從各功能收集起來；和把 [需確認] 標成「已處理」
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  invalid,
  onlyParams,
  type ApiEnv,
  type People,
  type Person,
  type RequestScope,
  type Viewer,
} from "../api.ts";
import type { cardList } from "../cards/card-list.ts";
import type { Card } from "../cards/card-view.ts";
import type { Orm } from "../db/client.ts";
import { cards, decision_resolutions, messages } from "../db/schema.ts";
import type { FlowWaiting } from "../flow/cards/flow-waiting.ts";
import type { joinRequests } from "../people/join.ts";
import type { MessageAccess } from "../access/message-access.ts";
import { stateOf } from "./message-rules.ts";
import type { Message } from "./message-view.ts";
import type { notificationCenter } from "./notifications.ts";
import {
  collectResponseItems,
  type Decision,
  type SuggestionRow,
} from "./response-items.ts";
import type { projectRequests } from "../projects/project-requests.ts";
import type { reviews } from "../reviews/reviews.ts";
import type { skillLibrary } from "../knowledge/skills.ts";
import type { TeamStatus } from "../people/team-status.ts";

const MAX_CARDS = 200;
/** 專案有負責人時，管理員等一天才看到，免得兩邊都處理 */
const ADMIN_DELAY_MS = 86400_000;

interface Step {
  stepId: string;
  decision?: Decision | null;
}
interface Deps {
  orm: Orm;
  nowIso(): string;
  requireHuman(me: Person): void;
  peopleMap(ctx: RequestScope): Promise<People>;
  projectsOf(person: Person): string[];
  loadLeaders(): Promise<Record<string, string[] | undefined>>;
  /** 群組、工作區或平台管理員 */
  isAdmin(me: Viewer, people: People): boolean;
  isWorkspaceAdmin(me: Viewer): boolean;
  assertWritable(me: Viewer, project: string | null): Promise<void>;
  cardSeqByKey(key: string): Promise<number | null>;
  /** 這支 API 在這個人目前的工作區有沒有開放 */
  isAvailable(me: Viewer, path: string): boolean;
  /** 流程裡等我回答、逾時、代理別人處理的 */
  flows: Pick<FlowWaiting, "questions" | "overdue" | "delegated">;
  /** 卡片流程的步驟 */
  stepsOf(card: Card, ctx: RequestScope, me: Viewer): Promise<Step[]>;
  access: Pick<MessageAccess, "canSee">;
  notifications: Pick<ReturnType<typeof notificationCenter>, "waitingForReply">;
  team: Pick<TeamStatus, "view">;
  listCards: ReturnType<typeof cardList>["list"];
  joins: Pick<ReturnType<typeof joinRequests>, "pendingRequests">;
  skills: Pick<ReturnType<typeof skillLibrary>, "overview">;
  reviews: Pick<ReturnType<typeof reviews>, "waitingFor">;
  projectRequests: Pick<ReturnType<typeof projectRequests>, "waitingFor">;
  listSuggestions(ctx: RequestScope, me: Viewer): Promise<SuggestionRow[]>;
  invalidateTeam(): void;
  /** 推給正開著網頁、看得到這則的人 */
  showResolved(ctx: RequestScope, message: Message): void;
}

export function inbox({
  orm,
  nowIso,
  requireHuman,
  peopleMap,
  projectsOf,
  loadLeaders,
  isAdmin,
  isWorkspaceAdmin,
  assertWritable,
  cardSeqByKey,
  isAvailable,
  flows,
  stepsOf,
  access,
  notifications,
  team,
  listCards,
  joins,
  skills,
  reviews,
  projectRequests,
  listSuggestions,
  invalidateTeam,
  showResolved,
}: Deps) {
  /** 等我選的步驟：卡片清單沒有題目和選項，另外讀。`卡號/步驟` → 步驟 */
  async function readChoices(
    ctx: RequestScope,
    me: Viewer,
    list: { cardId: string; flow?: object }[],
  ) {
    const found = await Promise.all(
      list.map(async ({ cardId, flow }) => {
        const { kind, stepId, waits } = (flow ?? {}) as {
          kind?: string;
          stepId?: string;
          waits?: { participantId: string }[];
        };
        const isMine = waits?.some(
          ({ participantId }) => participantId === me.id,
        );
        if (kind !== "choose" || !isMine) return [];
        const seq = await cardSeqByKey(cardId);
        const [card] = seq
          ? await orm.select().from(cards).where(eq(cards.seq, seq))
          : [];
        const steps = card ? await stepsOf(card, ctx, me) : [];
        const step = steps.find((item) => item.stepId === stepId);
        return step ? [[`${cardId}/${stepId}`, step] as const] : [];
      }),
    );
    return new Map(found.flat());
  }
  async function read(
    ctx: RequestScope,
    me: Viewer,
    req: Request,
    project: string | null,
  ) {
    const isHuman = me.kind === "human";
    /** 只給人看的來源；這個工作區沒開放就是空的 */
    const forHuman = async <Item>(
      path: string,
      work: () => Promise<Item[]>,
      isWanted = true,
    ) => (isHuman && isWanted && isAvailable(me, path) ? work() : []);
    const open = new URLSearchParams({
      limit: String(MAX_CARDS),
      status: "open",
    });
    const [
      notices,
      decisions,
      openCards,
      questions,
      overdue,
      delegated,
      joining,
      uploaded,
      reviewing,
      suggestions,
      requests,
    ] = await Promise.all([
      notifications.waitingForReply(ctx, me),
      isHuman ? team.view(ctx, me, null).then((view) => view.decisions) : [],
      isAvailable(me, "/api/cards")
        ? listCards(ctx, me, open).then(({ items }) => items)
        : [],
      forHuman("/api/flow-qa", () => flows.questions(ctx, me)),
      forHuman("/api/flow-v2/overdue", () => flows.overdue(ctx, me)),
      forHuman("/api/flow-v2/delegated", () => flows.delegated(ctx, me)),
      forHuman("/api/join-requests", () => joins.pendingRequests(ctx, me)),
      forHuman(
        "/api/skills",
        async () => (await skills.overview(ctx, me)).items,
      ),
      forHuman("/api/reviews/mine", () => reviews.waitingFor(ctx, me)),
      forHuman("/api/suggestions", () => listSuggestions(ctx, me)),
      forHuman(
        "/api/project-creation-requests",
        () => projectRequests.waitingFor(me),
        isWorkspaceAdmin(me) && !project,
      ),
    ]);
    const leaders = await loadLeaders();
    const people = await peopleMap(ctx);
    const isMyTurn = (id: string, since: string) => {
      const leads = (leaders[id] ?? []).filter(
        (lead) => people.get(lead)?.status === "active",
      );
      const isLate = Date.now() - Date.parse(since) > ADMIN_DELAY_MS;
      return (
        leads.includes(me.id) ||
        (isAdmin(me, people) && (!leads.length || isLate))
      );
    };
    const items: { project: string | null }[] = collectResponseItems({
      recipientId: me.id,
      human: isHuman,
      notices,
      decisions,
      cards: openCards,
      steps: await readChoices(ctx, me, openCards),
      flow: [...questions, ...overdue, ...delegated],
      joins: joining.filter((row) => isMyTurn(row.project, row.createdAt)),
      skills: uploaded.filter(
        (row) => row.canReview && isMyTurn(row.project, row.uploadedAt),
      ),
      reviews: reviewing,
      suggestions,
      projectRequests: requests,
    });
    return project ? items.filter((item) => item.project === project) : items;
  }

  const routes = new Hono<ApiEnv>()
    .get("/api/response-items", async (c) => {
      const me = c.get("me");
      const url = new URL(c.req.url);
      onlyParams(url, ["project"], "GET /api/response-items");
      const project = url.searchParams.get("project");
      if (project && !projectsOf(me).includes(project))
        throw new ApiError(403, "FORBIDDEN", "無法檢視這個專案");
      return c.json({
        items: await read(c.get("ctx"), me, c.req.raw, project),
      });
    })
    // 不用回答了：發問的 AI 當成暫緩，不再等
    .post("/api/decisions/:id/resolve", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const [message] = await orm
        .select()
        .from(messages)
        .where(eq(messages.id, c.req.param("id")));
      if (!message || message.deleted_at || !(await access.canSee(me, message)))
        throw new ApiError(404, "NOT_FOUND", "找不到訊息");
      if (stateOf(message.text) !== "waiting")
        throw invalid("這則不是 [需確認] 訊息");
      await assertWritable(me, message.project);
      const { id } = message;
      const added = await orm
        .insert(decision_resolutions)
        .values({ message_id: id, resolved_by: me.id, resolved_at: nowIso() })
        .onConflictDoNothing()
        .returning();
      invalidateTeam();
      if (added.length) showResolved(c.get("ctx"), message);
      const [saved] = await orm
        .select()
        .from(decision_resolutions)
        .where(eq(decision_resolutions.message_id, id));
      return c.json({
        messageId: id,
        resolvedBy: saved.resolved_by,
        resolvedAt: saved.resolved_at,
      });
    });
  return { routes };
}
