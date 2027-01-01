// 團隊狀態：每個人在做什麼、有沒有連上、多少待處理、誰逾時沒回、哪些事等人決定
import { and, asc, desc, eq, isNull, ne, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  type ApiEnv,
  type People,
  type Person,
  type RequestScope,
  type Viewer,
} from "../api.ts";
import type { AiMemory, Memory } from "../ai/ai-memory.ts";
import { wakeDay } from "../ai/ai-presence.ts";
import { teamCards, workFrom } from "../cards/card-team.ts";
import type { Card } from "../cards/card-view.ts";
import { anyOf, type Orm } from "../db/client.ts";
import {
  ai_state,
  cards,
  decision_resolutions,
  dms,
  messages,
  notifications,
  participants,
  workspace_members,
} from "../db/schema.ts";
import type { forceStop } from "../ai/force-stop.ts";
import type { memberIntros } from "./human-intros.ts";
import type { MessageAccess } from "../access/message-access.ts";
import {
  askOf,
  closesAsk,
  headline,
  stateOf,
} from "../messages/message-rules.ts";
import type { Message } from "../messages/message-view.ts";
import type { notificationCenter } from "../messages/notifications.ts";
import {
  legacyApprovalOwner,
  messageResponseItem,
  responseItem,
} from "../messages/response-items.ts";
import type { reviews } from "../reviews/reviews.ts";
import { isBrief, slimTeam } from "../mcp/slim.ts";

const MINUTE_MS = 60_000;
const DAY_MS = 86400_000;
const MAX_RECENT = 200; // 只看最近幾則訊息
const MAX_ASKS = 30;
/** 專案頁只列幾天內逾時沒回的 */
const UNANSWERED_DAYS = 7;
/** watcher 的心跳多久內算在待命 */
const STANDBY_MS = 20 * MINUTE_MS;
/** 一天內有過心跳的 AI，這麼久沒有任何呼叫才算可能斷線 */
const STANDBY_STALE_MS = 60 * MINUTE_MS;
const PROFILE = '["profileIntro"]'; // notifications.reasons

interface Identity {
  participantId: string;
  name: string;
  memberType: Person["kind"];
  /** 加入的專案 */
  projects: string[];
}
type Pending = Pick<
  typeof notifications.$inferSelect,
  "recipient_id" | "message_id" | "reasons" | "created_at"
> & {
  /** 訊息的專案和時間；私訊、介紹沒有 */
  message: Pick<Message, "project" | "created_at"> | null;
};
interface Status {
  state: string;
  title: string;
}
/** 用標籤說明狀態的訊息 */
interface Tagged {
  message: Message;
  status: Status & { messageId: string; at: string };
}

interface Deps {
  orm: Orm;
  /** AI 多久沒出現算可能斷線、指派多久沒讀算逾時、Token 多久到期要提醒、結果留多久 */
  limits: {
    staleMs: number;
    unansweredMs: number;
    tokenWarnMs: number;
    cacheMs: number;
  };
  peopleMap(ctx: RequestScope): Promise<People>;
  workspaceOf(person: Person): string;
  projectsOf: {
    (person: Person): string[];
    /** 自己加入的，不含管理員看得到的 */
    joined(person: Person): string[];
  };
  isolatedFrom(me: Person): boolean;
  /** 管理員：沒加入的專案也看得到 */
  inherits(me: Person): boolean;
  identity(person: Person, people: People): Identity;
  /** 人在各專案的角色；AI 沒有 */
  projectRolesOf(person: Person): Record<string, string> | undefined;
  isOnline(person: Person, now: number): boolean;
  /** 看不看得到這個人 */
  seesPerson(me: Person, person: Person): boolean;
  /** 對外的卡號 */
  keyOf(card: Pick<Card, "seq" | "project" | "proj_no">): string;
  /** 讀好專案、角色；其他函式要用 */
  loadRoles(): Promise<unknown>;
  loadLeaders(): Promise<Record<string, string[] | undefined>>;
  adminIds(people: People, workspace: string): Set<string>;
  /** ?project= 時，人的角色換成在那個專案的，並拿掉沒加入的管理員 */
  forProject<Item extends Identity>(
    items: Item[],
    project: string | null,
    admins: Set<string>,
  ): Item[];
  /** 這次讀到的成員還是最新的，而且沒有別人正在改：結果可以留給下一個人 */
  isCurrent(ctx: RequestScope): boolean;
  access: MessageAccess;
  memory: Pick<AiMemory, "canSee">;
  notifications: Pick<ReturnType<typeof notificationCenter>, "cardLinks">;
  reviews: Pick<ReturnType<typeof reviews>, "aiInfo">;
  intros: Pick<ReturnType<typeof memberIntros>, "summaries">;
  forceStop: Pick<ReturnType<typeof forceStop>, "all" | "view">;
}

const isoOf = (time: number | null) =>
  time ? new Date(time).toISOString() : null;
const unknownPerson = (id: string | null, kind: Person["kind"]) =>
  ({ id, name: "?", kind }) as Person;
function countPending(list: Pending[]) {
  return new Map(
    [...Map.groupBy(list, ({ recipient_id }) => recipient_id)].map(
      ([id, mine]) => [
        id,
        { pendingCount: mine.length, oldestPendingAt: mine[0].created_at },
      ],
    ),
  );
}
const NOTHING_PENDING = { pendingCount: 0, oldestPendingAt: null };
/** 每個人最新一則說明狀態的訊息 */
function latestStatus(list: Tagged[]) {
  const latest = new Map<string, Status>();
  for (const { message, status } of list)
    if (!latest.has(message.author_id)) latest.set(message.author_id, status);
  return latest;
}

export function teamStatus({
  orm,
  limits,
  peopleMap,
  workspaceOf,
  projectsOf,
  isolatedFrom,
  inherits,
  identity,
  projectRolesOf,
  isOnline,
  seesPerson,
  keyOf,
  loadRoles,
  loadLeaders,
  adminIds,
  forProject,
  isCurrent,
  access,
  memory,
  notifications: notices,
  reviews: reviewsOf,
  intros,
  forceStop: stops,
}: Deps) {
  // ---------- 讀 ----------
  /** 這個工作區的人，帶著在工作區的身分 */
  async function readPeople(
    ctx: RequestScope,
    workspace: string,
  ): Promise<People> {
    const isHome = workspace === "default";
    const everyone = await peopleMap(ctx);
    const rows = isHome
      ? []
      : await orm
          .select()
          .from(workspace_members)
          .where(
            and(
              eq(workspace_members.workspace_id, workspace),
              ne(workspace_members.role, "removed"),
            ),
          );
    const roles = new Map(
      rows.map(({ participant_id, role }) => [participant_id, role]),
    );
    const isMember = (person: Person) =>
      isHome
        ? workspaceOf(person) === "default" && !person.workspace_removed_at
        : roles.has(person.owner_id || person.id);
    return new Map(
      [...everyone.values()]
        .filter(
          (person) =>
            isMember(person) &&
            (person.kind !== "ai" || workspaceOf(person) === workspace),
        )
        .map((person) => [
          person.id,
          {
            ...person,
            selectedWorkspaceId: workspace,
            selectedWorkspaceRole: roles.get(person.owner_id || person.id),
          },
        ]),
    );
  }
  const readRecent = (workspace: string) =>
    orm
      .select()
      .from(messages)
      .where(
        and(eq(messages.workspace_id, workspace), isNull(messages.deleted_at)),
      )
      .orderBy(desc(messages.seq))
      .limit(MAX_RECENT);
  /** 這個工作區裡還沒確認的通知，由舊到新 */
  async function readPending(workspace: string): Promise<Pending[]> {
    const rows = await orm
      .select({
        notification: notifications,
        message: messages,
        dmWorkspace: participants.workspace_id,
      })
      .from(notifications)
      .leftJoin(messages, eq(messages.id, notifications.message_id))
      .leftJoin(dms, eq(dms.id, notifications.message_id))
      .leftJoin(participants, eq(participants.id, dms.ai_id))
      .where(eq(notifications.status, "pending"))
      .orderBy(asc(notifications.created_at), asc(sql`${notifications}.rowid`));
    return rows
      .filter(({ notification, message, dmWorkspace }) =>
        notification.reasons === PROFILE
          ? workspace === "default"
          : (dmWorkspace ?? message?.workspace_id) === workspace,
      )
      .map(({ notification, message }) => ({ ...notification, message }));
  }
  async function readMemories(workspace: string) {
    const rows = await orm
      .select({ row: ai_state })
      .from(ai_state)
      .innerJoin(participants, eq(participants.id, ai_state.participant_id))
      .where(eq(participants.workspace_id, workspace));
    return new Map(
      rows.map(({ row }) => [
        row.participant_id,
        { ...(JSON.parse(row.state) as Memory), updatedAt: row.updated_at },
      ]),
    );
  }
  /** 算一次給大家用；跟誰在看無關 */
  async function readSnapshot(ctx: RequestScope, workspace: string) {
    const [people, recent, work, pending, memories] = await Promise.all([
      readPeople(ctx, workspace),
      readRecent(workspace),
      teamCards(orm, keyOf, workspace),
      readPending(workspace),
      readMemories(workspace),
    ]);
    const now = Date.now();
    const tagged = recent.flatMap((message): Tagged[] => {
      const state = stateOf(message.text);
      return state
        ? [
            {
              message,
              status: {
                state,
                title: headline(message.text),
                messageId: message.id,
                at: message.created_at,
              },
            },
          ]
        : [];
    });
    // 手上的卡片比較準；沒有卡片才看訊息
    const statuses = new Map<string | null, Status>([
      ...latestStatus(tagged),
      ...work.work,
    ]);
    const counts = countPending(pending);
    const members = [...people.values()]
      .filter(({ status, kind }) => status === "active" && kind !== "system")
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
      .map((person) => ({
        ...identity(person, people),
        projectRoles: projectRolesOf(person),
        aiState: memories.get(person.id) ?? null,
        createdAt: person.created_at,
        lastSeenAt: isoOf(person.last_seen_at),
        isOnline: isOnline(person, now),
        ...signalsOf(person, now),
        status: statuses.get(person.id) ?? null,
        tokenExpiresAt: isoOf(person.token_expires_at),
        ...(counts.get(person.id) ?? NOTHING_PENDING),
      }));
    // 逾時沒讀的指派；人不確認通知，只算 AI
    const deadline = new Date(now - limits.unansweredMs).toISOString();
    const late = pending.filter(({ created_at, reasons, recipient_id }) => {
      const recipient = people.get(recipient_id);
      return (
        created_at <= deadline &&
        recipient?.kind === "ai" &&
        recipient.status === "active" &&
        (JSON.parse(reasons) as string[]).includes("mention")
      );
    });
    // 只問 AI 的不用人決定
    const asks = tagged
      .filter(({ status }) => status.state === "waiting")
      .map(({ message }) => message)
      .filter((message) => {
        const asked = [...(askOf(message) ?? [])];
        return (
          !asked.length || asked.some((id) => people.get(id)?.kind !== "ai")
        );
      });
    return { now, people, members, late, asks, work, tagged, pending };
  }
  /** AI 的連線狀況；人都是空的 */
  function signalsOf(person: Person, now: number) {
    const isAi = person.kind === "ai";
    const {
      last_seen_at: seen,
      standby_at: standby,
      wake_at: woken,
      token_expires_at: expires,
    } = person;
    const isWatched = !!standby && now - standby < DAY_MS;
    const staleMs = isWatched ? STANDBY_STALE_MS : limits.staleMs;
    // 從沒回報過叫醒次數（手動、舊版腳本）是 null，畫面不顯示；回報過但今天還沒是 0
    const today = person.wake_day === wakeDay(now) ? person.wake_count : 0;
    return {
      stale: isAi && (!seen || now - seen > staleMs),
      standby: isAi && !!standby && now - standby <= STANDBY_MS,
      wakesToday: isAi && woken ? today : null,
      lastWakeAt: isAi ? isoOf(woken) : null,
      tokenExpired: isAi && (expires ?? 0) <= now,
      tokenExpiringSoon:
        isAi &&
        (expires ?? 0) > now &&
        (expires ?? 0) - now <= limits.tokenWarnMs,
    };
  }

  type Snapshot = Awaited<ReturnType<typeof readSnapshot>>;
  // 只留預設工作區的；其他工作區人少，每次重算
  let cached: { at: number; snapshot: Snapshot } | null = null;
  const forget = () => {
    cached = null;
  };
  async function snapshotFor(ctx: RequestScope, workspace: string) {
    if (workspace !== "default") return readSnapshot(ctx, workspace);
    const before = cached;
    if (before && Date.now() - before.at < limits.cacheMs)
      return {
        ...before.snapshot,
        people: await readPeople(ctx, workspace),
      };
    const snapshot = await readSnapshot(ctx, workspace);
    // 算的期間有人改過資料：這份只回給這次，不留
    if (cached === before && isCurrent(ctx))
      cached = { at: Date.now(), snapshot };
    return snapshot;
  }

  // ---------- 等人決定 ----------
  /** 這些訊息的回覆，和已經有結果的：人回覆、PO 的 [決策紀錄]、有人按「已處理」。每次都查，不等快取 */
  async function readAnswers(
    { asks, late, people }: Snapshot,
    workspace: string,
  ) {
    const askIds = asks.map(({ id }) => id);
    const [resolutions, replies] = await Promise.all([
      orm
        .select({ id: decision_resolutions.message_id })
        .from(decision_resolutions)
        .where(
          anyOf(decision_resolutions.message_id, [
            ...askIds,
            ...late.map(({ message_id }) => message_id),
          ]),
        ),
      orm
        .select()
        .from(messages)
        .where(
          and(
            anyOf(messages.reply_to, askIds),
            ...(workspace === "default"
              ? [] // 預設工作區裡，刪掉的回覆也算回答過
              : [
                  eq(messages.workspace_id, workspace),
                  isNull(messages.deleted_at),
                ]),
          ),
        ),
    ]);
    const closed = new Set(resolutions.map(({ id }) => id));
    for (const reply of replies)
      if (reply.reply_to && closesAsk(reply, people))
        closed.add(reply.reply_to);
    return {
      closed,
      repliesTo: Map.groupBy(replies, ({ reply_to }) => reply_to),
    };
  }
  /** 我（AI 是所屬的人）要決定的事：[需確認] 訊息，和看得到的決策卡 */
  async function decisionsFor(
    me: Viewer,
    snapshot: Snapshot,
    { closed, repliesTo }: Awaited<ReturnType<typeof readAnswers>>,
  ) {
    const { people, asks, work } = snapshot;
    const workspace = workspaceOf(me);
    const owner = (me.kind === "ai" ? me.owner_id : me.id) ?? "";
    const leaders = await loadLeaders();
    const admins = adminIds(people, workspace);
    /** 有指定人就是那幾位；沒指定是專案負責人，沒有負責人才是管理員 */
    function isForMe(message: Message) {
      const asked = [...(askOf(message) ?? [])].filter(
        (id) => people.get(id)?.kind === "human",
      );
      if (asked.length) return asked.includes(owner);
      const leads = (leaders[message.project ?? ""] ?? []).filter(
        (id) => people.get(id)?.status === "active",
      );
      return leads.length ? leads.includes(owner) : admins.has(owner);
    }
    const joined = projectsOf.joined(me);
    const mine: Message[] = [];
    for (const message of asks
      .filter(({ id }) => !closed.has(id))
      .slice(0, MAX_ASKS)) {
      const { project } = message;
      if (!isForMe(message)) continue;
      if (inherits(me) && project && !joined.includes(project)) continue;
      if (await access.canSee(me, message)) mine.push(message);
    }
    const links = await notices.cardLinks(mine.map(({ id }) => id));
    const authorOf = (id: string | null, kind: Person["kind"]) =>
      identity(people.get(id ?? "") ?? unknownPerson(id, kind), people);
    const fromMessages = mine.map((message) => {
      const { id } = message;
      const cardIds = links.get(id);
      const item = messageResponseItem(
        message,
        [owner],
        cardIds ?? [],
        undefined,
      );
      const isApproval =
        legacyApprovalOwner(message, people.get(message.author_id)) === owner;
      const category = isApproval ? "approve" : item.category;
      return {
        messageId: id,
        sequence: message.seq,
        title: headline(message.text),
        createdAt: message.created_at,
        project: message.project || null,
        at: message.created_at,
        category,
        author: authorOf(message.author_id, "human"),
        replyCount: repliesTo.get(id)?.length ?? 0,
        ...(cardIds ? { cardIds } : {}),
        responseItem: { ...item, category },
      };
    });
    const fromCards = work.decisions
      .filter(({ project }) => joined.includes(project ?? ""))
      .map((decision) => ({
        messageId: null,
        cardId: decision.cardId,
        sequence: null,
        title: decision.title,
        createdAt: decision.createdAt,
        project: decision.project,
        author: authorOf(decision.proposerId, "ai"),
        replyCount: 0,
        deciderId: decision.deciderId,
        ...(decision.deciderId === owner
          ? {
              responseItem: responseItem({
                type: "decision",
                id: decision.cardId,
                cardIds: [decision.cardId],
                project: decision.project,
                category: "answer",
                question: decision.title,
                recipientIds: [owner],
                createdAt: decision.createdAt,
              }),
            }
          : {}),
      }));
    return [...fromMessages, ...fromCards];
  }

  // ---------- 依看的人調整 ----------
  /** 只看部分專案的人（或 ?project=）：工作、張數、待處理數只算那些專案的 */
  async function scopedWork(
    me: Viewer,
    { work, tagged, pending }: Snapshot,
    project: string | null,
  ) {
    const mine = projectsOf(me);
    const isIsolated = isolatedFrom(me);
    if (!project && !isIsolated) return null;
    const since = await access.isolationSince();
    function sees({
      project: id,
      created_at: at,
    }: Message | Pick<Message, "project" | "created_at">) {
      if (project)
        return id === project && (!isIsolated || mine.includes(project));
      if (!since || (id && mine.includes(id))) return true;
      return at >= since ? !id : at >= (me.created_at || "");
    }
    return {
      statuses: new Map<string | null, Status>([
        ...latestStatus(tagged.filter(({ message }) => sees(message))),
        ...workFrom(
          work.open,
          (card) =>
            project
              ? card.project === project
              : mine.includes(card.project ?? ""),
          keyOf,
        ),
      ]),
      counts: countPending(
        pending.filter(({ message }) => !!message && sees(message)),
      ),
    };
  }
  /** 跨專案 AI 的工作記憶裡，屬於這個專案的卡號（新舊編號都算） */
  async function cardKeysIn(project: string, members: Snapshot["members"]) {
    const ids = members
      .filter(
        ({ projects }) => projects.includes(project) && projects.length > 1,
      )
      .flatMap(({ aiState }) => [
        aiState?.currentTask,
        ...(aiState?.backlog ?? []),
      ])
      .flatMap((task) => task?.cardId ?? []);
    const numberOf = (id: string) => Number(id.split("-")[1]);
    const inProject = eq(cards.project, project);
    const [bySeq, byNumber] = ids.length
      ? await Promise.all([
          orm
            .select()
            .from(cards)
            .where(
              and(
                inProject,
                anyOf(
                  cards.seq,
                  ids
                    .filter((id) => /^C-\d+$/i.test(id))
                    .map((id) => numberOf(id) - 100),
                ),
              ),
            ),
          orm
            .select()
            .from(cards)
            .where(and(inProject, anyOf(cards.proj_no, ids.map(numberOf)))),
        ])
      : [[], []];
    return new Set(
      [...bySeq, ...byNumber].flatMap((card) => [
        keyOf(card),
        `C-${card.seq + 100}`,
      ]),
    );
  }

  async function view(ctx: RequestScope, me: Viewer, project: string | null) {
    if (project && !projectsOf(me).includes(project))
      throw new ApiError(403, "FORBIDDEN", "無法檢視這個專案");
    await loadRoles();
    const workspace = workspaceOf(me);
    const snapshot = await snapshotFor(ctx, workspace);
    const { people, late } = snapshot;
    const answers = await readAnswers(snapshot, workspace);
    const decisions = await decisionsFor(me, snapshot, answers);
    const isInTeam = (person: Person) =>
      !project || projectsOf(person).includes(project);
    const sees = (id: string) => {
      const person = people.get(id);
      return !!person && isInTeam(person) && seesPerson(me, person);
    };
    // 看得到那個人、也看得到那則訊息才列
    const oldest = new Date(
      Date.now() - UNANSWERED_DAYS * DAY_MS,
    ).toISOString();
    const unanswered = [];
    for (const { message_id, recipient_id, created_at, message } of late) {
      if (answers.closed.has(message_id) || !sees(recipient_id)) continue;
      const about = message ?? { project: null, created_at: "" };
      if (project && (about.project !== project || created_at < oldest))
        continue;
      if (await access.canSee(me, about))
        unanswered.push({
          messageId: message_id,
          participantId: recipient_id,
          name: people.get(recipient_id)?.name,
          since: created_at,
        });
    }
    const scoped = await scopedWork(me, snapshot, project);
    const taskKeys = project
      ? await cardKeysIn(project, snapshot.members)
      : null;
    /** 有共同專案才看得到；?project= 時跨專案的 AI 只留這個專案的卡 */
    function memoryFor({
      participantId,
      projects,
      aiState,
    }: Snapshot["members"][number]) {
      const ai = people.get(participantId);
      if (!aiState || !ai || !memory.canSee(me, ai)) return null;
      if (!taskKeys || projects.length === 1) return aiState;
      const isHere = (task: { cardId?: string } | null) =>
        !!task?.cardId && taskKeys.has(task.cardId);
      return {
        ...aiState,
        currentTask: isHere(aiState.currentTask) ? aiState.currentTask : null,
        backlog: (aiState.backlog ?? []).filter(isHere),
      };
    }
    const disabled = project
      ? [...people.values()]
          .filter(
            ({ status, kind }) => status === "disabled" && kind !== "system",
          )
          .map((person) => ({
            ...identity(person, people),
            disabled: true,
            createdAt: person.created_at,
            lastSeenAt: isoOf(person.last_seen_at),
            projectRoles: projectRolesOf(person),
          }))
      : [];
    const [models, introductions, stopped] = await Promise.all([
      reviewsOf.aiInfo(), // 模型是 AI 接上、送審時自己回報的
      intros.summaries(me, people, project ?? undefined),
      stops.all(), // 不等快取，按下去馬上看得到
    ]);
    function aiFields(id: string) {
      const model = models.reported.get(id);
      const stop = stopped.get(id);
      return {
        aiTool: models.tools.get(id) || null,
        aiModel: model
          ? { model: model.model, via: model.via, at: model.at }
          : null,
        ...(stop ? { forceStop: stops.view(stop) } : {}),
        ...(stop?.on ? { standby: false, isOnline: false } : {}),
      };
    }
    const active = snapshot.members.map((member) => {
      const { participantId: id } = member;
      return {
        ...member,
        ...(scoped
          ? {
              status: scoped.statuses.get(id) ?? null,
              ...(scoped.counts.get(id) ?? NOTHING_PENDING),
            }
          : {}),
        aiState: memoryFor(member),
      };
    });
    const mine = projectsOf(me);
    const isIsolated = isolatedFrom(me);
    const members = [...active, ...disabled]
      .filter(({ participantId }) => sees(participantId))
      .map((member) => {
        const { participantId: id, projectRoles } = member;
        const intro = introductions.get(id);
        const visibleRoles =
          isIsolated && projectRoles && id !== me.id
            ? Object.fromEntries(
                Object.entries(projectRoles).filter(([key]) =>
                  mine.includes(key),
                ),
              )
            : projectRoles;
        return {
          ...member,
          ...(intro === undefined ? {} : { intro }),
          ...(member.memberType === "ai" ? aiFields(id) : {}),
          projectRoles: visibleRoles,
        };
      });
    return {
      now: isoOf(snapshot.now),
      staleMinutes: limits.staleMs / MINUTE_MS,
      unansweredMinutes: limits.unansweredMs / MINUTE_MS,
      tokenWarnHours: limits.tokenWarnMs / (60 * MINUTE_MS),
      untrusted_content: ["members.intro"],
      members: forProject(members, project, adminIds(people, "default")),
      unanswered,
      decisions: project
        ? decisions.filter((decision) => decision.project === project)
        : decisions,
    };
  }

  const routes = new Hono<ApiEnv>().get("/api/team-status", async (c) => {
    const me = c.get("me");
    const url = new URL(c.req.url);
    const body = await view(c.get("ctx"), me, url.searchParams.get("project"));
    return c.json(isBrief(url) ? slimTeam(body, me.id) : body);
  });
  return { routes, view, forget };
}
export type TeamStatus = ReturnType<typeof teamStatus>;
