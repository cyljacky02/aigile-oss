// 發訊息：檢查內容、決定發給誰和要誰回覆、存訊息和通知、叫醒 AI、推給畫面。成員發文和平台自動發的都走這裡
import { and, eq, ne } from "drizzle-orm";
import {
  ApiError,
  invalid,
  type Db,
  type People,
  type Person,
  type RequestScope,
  type Statement,
} from "./api.ts";
import { asStatement, type Orm } from "./db/client.ts";
import {
  files,
  message_recipients,
  messages,
  notifications,
  workspace_members,
} from "./db/schema.ts";
import { parseMentions } from "./mentions.js";
import type { MessageAccess } from "./message-access.ts";
import { isAnnouncement, needsWake, stateOf } from "./message-rules.ts";
import type { Message, MessageView, messageViews } from "./message-view.ts";
import {
  blockMessage,
  formatProblems,
  passWarning,
  typoWarnings,
} from "./post-format.ts";
import { optionWarnings } from "./questions.ts";
import { handoffWarning, wakeHintWarnings } from "./wake-hint.js";

export const MAX_TEXT = 2000;
const MAX_REQUEST_ID = 128;
const MAX_ROLES = 5;
const MAX_ROLE = 30;
const MAX_DOCS = 4;
const MAX_DOC_ID = 64;

type Scope = Partial<RequestScope>;
type Body = Record<string, unknown>;
export interface SendOptions {
  /** 附件，已經檢查過。一個用 fileId 或 fileIds 都可以 */
  fileId?: string | null;
  fileIds?: string[] | null;
  /** 引用的專案文件 */
  docIds?: string[] | null;
  /** 成員自己發的：檢查收件人和專案，AI 的格式不對先擋。平台代發的不檢查 */
  checkProject?: boolean;
  /** 平台發的公告：不檢查密鑰、唯讀，也不認內文的 @名字 */
  systemNotice?: boolean;
  /** 要送給外部服務的事件掛哪張卡；null 是沒有卡，沒帶就不送 */
  deliveryCardSeq?: number | null;
  allowSelfRecipient?: boolean;
}
export interface Sent {
  message: MessageView;
  /** 同一個 requestId 已經發過，回原本那則 */
  duplicate: boolean;
  warnings?: string[];
}
interface Deps {
  orm: Orm;
  /** 訊息、收件人、通知要一起存；平台代發的不一定在請求的交易裡 */
  db: Pick<Db, "batch">;
  randId(prefix: string): string;
  nowIso(): string;
  sha256(text: string): Promise<string>;
  /** 密鑰、接入連結不能貼到群組 */
  assertNoSecret(text: string): Promise<void>;
  /** AI 的同一份草稿被擋第幾次；擋夠了是 0，照送 */
  countBlocked(
    authorId: string,
    requestId: string,
    text: string,
  ): Promise<number>;
  peopleMap(ctx: Scope): Promise<People>;
  workspaceOf(item: Person | Message): string;
  PROJECTS: string[];
  projectsOf: {
    (person: Person): string[];
    /** 自己加入的，不含管理員看得到的 */
    joined(person: Person): string[];
  };
  nameOf(project: string): string;
  /** 用名稱或代號找看得到的專案 */
  findProject(
    name: string,
    me: Person,
  ): { id: string; name: string } | undefined;
  isolatedFrom(me: Person): boolean;
  assertWritable(me: Person, project: string | null): Promise<void>;
  /** 讀好唯讀名單和專案角色；roIn、roleNamesIn 要用 */
  memberReady(): Promise<unknown>;
  /** 在這個專案是唯讀 */
  roIn(person: Person | undefined, project: string): boolean;
  roleNamesIn(person: Person, project: string): string[];
  /** 訂閱這種訊息的外部服務，要跟訊息一起存的送件紀錄 */
  deliveriesFor(
    project: string,
    id: string,
    text: string,
    cardSeq: number | null,
  ): Promise<Statement[]>;
  access: Pick<MessageAccess, "canSee">;
  view: Pick<ReturnType<typeof messageViews>, "view" | "findUnquotable">;
  /** 叫醒 AI */
  ring(
    ids: string[],
    at: string,
    about: { messageId: string; authorId: string; workspace: string },
  ): void;
  /** 推播到手機、電腦的通知 */
  push(message: {
    ids: string[];
    messageId: string;
    text: string;
    requestId: string;
    authorName: string;
    project: string | null;
  }): void;
  /** 推給正開著網頁、看得到這則的人 */
  showLive(
    people: People,
    message: Pick<Message, "id" | "project" | "created_at" | "workspace_id">,
    recipientIds: string[],
  ): Promise<void>;
  invalidateTeam(): void;
}

/** 引用的文件；沒帶是 null */
export function readDocIds(value: unknown) {
  if (value === undefined || value === null) return null;
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.some((id) => typeof id !== "string" || !id || id.length > MAX_DOC_ID)
  )
    throw invalid(`docIds 需為 1～${MAX_DOCS} 個 docId 的陣列`);
  const ids = value as string[];
  if (new Set(ids).size !== ids.length) throw invalid("docIds 不可重複");
  if (ids.length > MAX_DOCS)
    throw new ApiError(
      400,
      "TOO_MANY_DOCS",
      `一則訊息最多引用 ${MAX_DOCS} 個文件`,
    );
  return ids;
}
/** 編碼錯誤的中文會變成 ???? 或 U+FFFD。人打 ???? 是表示疑問，只擋 AI；網址裡的不算 */
const isGarbled = (me: Person, text: string) =>
  text.includes("\uFFFD") ||
  (me.kind === "ai" && /\?{4,}/.test(text.replace(/https?:\/\/\S+/g, "")));
function readRoles(value: unknown) {
  if (value === undefined || value === null) return null;
  if (
    !Array.isArray(value) ||
    value.length > MAX_ROLES ||
    value.some(
      (role) =>
        typeof role !== "string" ||
        !role.trim() ||
        role.trim().length > MAX_ROLE,
    )
  )
    throw invalid('roles 要是角色陣列（最多 5 個），例如 ["UX"]');
  return [...new Set((value as string[]).map((role) => role.trim()))];
}

export function messageSender({
  orm,
  db,
  randId,
  nowIso,
  sha256,
  assertNoSecret,
  countBlocked,
  peopleMap,
  workspaceOf,
  PROJECTS,
  projectsOf,
  nameOf,
  findProject,
  isolatedFrom,
  assertWritable,
  memberReady,
  roIn,
  roleNamesIn,
  deliveriesFor,
  access,
  view,
  ring,
  push,
  showLive,
  invalidateTeam,
}: Deps) {
  // ---------- 讀進來 ----------
  async function readContent(me: Person, body: Body, isNotice: boolean) {
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text || text.length > MAX_TEXT)
      throw invalid(`text 需為 1～${MAX_TEXT} 字`);
    if (isGarbled(me, text))
      throw new ApiError(
        400,
        "INVALID_ENCODING",
        "內容看起來是亂碼（連續問號或 U+FFFD），請改用 UTF-8 送出，例如 Node fetch 或 curl --data-binary @檔案.json。",
      );
    if (!isNotice) await assertNoSecret(text);
    const requestId =
      typeof body.requestId === "string" ? body.requestId.trim() : "";
    if (!requestId || requestId.length > MAX_REQUEST_ID)
      throw invalid("requestId 為必填，長度 1～128");
    const audience = body.audience ?? null;
    if (audience !== null && audience !== "all")
      throw invalid('audience 只能是 "all"');
    const to: unknown = body.recipientIds ?? [];
    if (!Array.isArray(to)) throw invalid("recipientIds 需為陣列");
    if (audience && to.length)
      throw invalid('audience: "all" 不可與 recipientIds 同時提供');
    const asked: unknown = body.replyFrom ?? null;
    if (asked !== null && !Array.isArray(asked))
      throw invalid("replyFrom 需為陣列");
    return {
      text,
      requestId,
      audience,
      to: to.map(String),
      /** 收件人裡要回覆的人，其他是知會；沒帶是 null */
      asked: asked && [...new Set(asked.map(String))],
      replyToId: body.replyToMessageId ? String(body.replyToMessageId) : null,
    };
  }
  type Content = Awaited<ReturnType<typeof readContent>>;
  /** 同一個 requestId 重送時，比對內容有沒有變。跟資料庫裡的舊資料比，格式不能改 */
  function hashOf(
    { text, to, replyToId, audience, asked }: Content,
    fileIds: string[],
    docIds: string[] | null,
    roles: unknown,
  ) {
    const parts: unknown[] = [
      text,
      [...new Set(to)].sort(),
      replyToId,
      audience,
      fileIds.length > 1 ? fileIds : (fileIds[0] ?? null),
    ];
    if (asked) parts.push(asked);
    if (docIds) parts.push({ docIds });
    if (roles !== undefined && roles !== null) parts.push({ roles });
    return sha256(JSON.stringify(parts));
  }
  async function findSent(me: Person, requestId: string) {
    const [message] = await orm
      .select()
      .from(messages)
      .where(
        and(eq(messages.author_id, me.id), eq(messages.request_id, requestId)),
      );
    return message as Message | undefined;
  }
  const repeated = async (ctx: Scope, message: Message): Promise<Sent> => ({
    message: await view.view(ctx, message),
    duplicate: true,
  });
  async function readReplyTo(me: Person, id: string | null) {
    if (!id) return null;
    const [message] = await orm
      .select()
      .from(messages)
      .where(eq(messages.id, id));
    // 看不到的當作不存在：不能藉回覆把話發進別的專案，也不透露訊息存在
    if (!message || !(await access.canSee(me, message)))
      throw new ApiError(404, "NOT_FOUND", "replyToMessageId 不存在");
    if (message.deleted_at)
      throw new ApiError(410, "MESSAGE_DELETED", "這則訊息已刪除");
    return message;
  }
  /** 這個工作區的人 */
  async function membersOf(
    everyone: People,
    workspace: string,
  ): Promise<People> {
    const members =
      workspace === "default"
        ? null
        : new Set(
            (
              await orm
                .select({ id: workspace_members.participant_id })
                .from(workspace_members)
                .where(
                  and(
                    eq(workspace_members.workspace_id, workspace),
                    ne(workspace_members.role, "removed"),
                  ),
                )
            ).map(({ id }) => id),
          );
    const isMember = (person: Person) =>
      members
        ? members.has(person.owner_id || person.id)
        : workspaceOf(person) === "default" && !person.workspace_removed_at;
    return new Map(
      [...everyone].filter(
        ([, person]) =>
          (person.kind !== "ai" || workspaceOf(person) === workspace) &&
          isMember(person),
      ),
    );
  }

  // ---------- 專案 ----------
  /** 發到哪個專案；null 是全部專案 */
  function readProject(
    me: Person,
    value: unknown,
    text: string,
    replyTo: Message | null,
    isChecked: boolean,
  ) {
    const mine = projectsOf(me);
    const joined = projectsOf.joined(me); // 沒帶時的預設值只看自己加入的
    let project: string | null;
    if (value === undefined || value === null || value === "") {
      if (isChecked && joined.length > 1)
        throw new ApiError(
          400,
          "PROJECT_REQUIRED",
          `你屬於多個專案，發訊息一定要帶 project（${joined.map(nameOf).join("、")}）；要發給全部專案請明確帶 project: "all"。`,
        );
      const inherited = replyTo?.project ?? null;
      const canInherit = !isolatedFrom(me) || mine.includes(inherited ?? "");
      if (joined.length === 1) project = joined[0];
      else project = canInherit ? inherited : null;
    } else if (value === "all") project = null;
    else {
      const found = PROJECTS.find((id) => id === value);
      if (!found) {
        const choices = workspaceOf(me) === "default" ? PROJECTS : mine;
        throw invalid(`project 需為：${choices.join("、")}、all`);
      }
      if (!mine.includes(found))
        throw new ApiError(
          403,
          "PROJECT_FORBIDDEN",
          '你不屬於這個專案，只能發自己專案或全部專案（project: "all"）的訊息。',
        );
      project = found;
    }
    if (!project && workspaceOf(me) !== "default")
      throw invalid("請指定此工作區內的專案");
    if (isChecked) assertSameName(me, text, project);
    return project;
  }
  /** 開頭寫【專案】就要發到那個專案 */
  function assertSameName(me: Person, text: string, project: string | null) {
    const name = /^\s*(?:\[[^\]\n]{1,12}\]\s*)?【([^】\n]{1,20})】/.exec(
      text,
    )?.[1];
    const named = name ? findProject(name, me) : undefined;
    if (!named || named.id === project) return;
    const now = project ? `「${nameOf(project)}」` : "全部專案";
    throw new ApiError(
      400,
      "PROJECT_TEXT_MISMATCH",
      `訊息開頭寫【${named.name}】，project 必須帶 ${named.id}（目前是${now}）。真的要發給全部專案，請把開頭改成【全部專案】。`,
    );
  }
  /** 這些文件能不能引用到這個專案的訊息：只給人看的卡片附件不能貼到群組，AI 也會看到 */
  async function assertQuotable(
    me: Person,
    docIds: string[],
    project: string | null,
  ) {
    if (!project)
      throw invalid(
        "docIds 要搭配單一專案的訊息（project 不能是 all）：文件屬於專案文件區",
      );
    if (!projectsOf(me).includes(project))
      throw new ApiError(
        404,
        "DOC_NOT_FOUND",
        `你不在「${nameOf(project)}」，不能引用它的文件`,
      );
    const missing = await view.findUnquotable(docIds, project);
    if (missing)
      throw new ApiError(
        404,
        "DOC_NOT_FOUND",
        `找不到可以引用的文件 ${missing}：要在「${nameOf(project)}」的文件區、還沒刪除（只給人看的卡片附件不能貼到群組）`,
      );
  }

  // ---------- 發給誰 ----------
  const isActive = ({ status, kind }: Person) =>
    status === "active" && kind !== "system";
  /**
   * @角色：在這個專案擔任它的人，不含自己和唯讀的。
   * Token 過期的 AI 照樣收，上線看得到，只在提醒裡列出來
   */
  async function readRoleMembers(
    me: Person,
    people: People,
    roles: string[],
    project: string,
  ) {
    await memberReady();
    const others = [...people.values()].filter(
      (person) =>
        isActive(person) &&
        person.id !== me.id &&
        projectsOf(person).includes(project) &&
        !roIn(person, project),
    );
    const namesOf = (list: Person[]) => list.map(({ name }) => name).join("、");
    return roles.map((role) => {
      const list = others.filter((person) =>
        roleNamesIn(person, project).includes(role),
      );
      if (!list.length) {
        const choices = new Set(
          others.flatMap((person) => roleNamesIn(person, project).slice(0, 1)),
        );
        throw new ApiError(
          400,
          "ROLE_EMPTY",
          `「${nameOf(project)}」除了你沒有人擔任 ${role}；可以 @ 的角色：${[...choices].join("、") || "（沒有）"}`,
        );
      }
      const expired = list.filter(
        (person) =>
          person.kind === "ai" &&
          !("cloud_conn" in person && person.cloud_conn) &&
          person.token_expires_at &&
          person.token_expires_at <= Date.now(),
      );
      return {
        ids: list.map(({ id }) => id),
        warning:
          `@${role} 通知 ${list.length} 位：${namesOf(list)}` +
          (expired.length
            ? `；Token 過期、現在叫不醒：${namesOf(expired)}`
            : ""),
      };
    });
  }
  /** 內文的 @名字。同名的要寫短代碼，或另外在收件人裡指定 */
  function readMentions(
    me: Person,
    people: People,
    { text, to, asked, audience }: Content,
    project: string | null,
  ) {
    const members = [...people.values()].filter(
      (person) =>
        isActive(person) && (!project || projectsOf(person).includes(project)),
    );
    const { codedIds, ambiguous } = parseMentions(text, members, {
      selfId: me.id,
    }) as {
      codedIds: string[];
      ambiguous: { name: string; candidates: Person[] }[];
    };
    if (audience) return codedIds;
    const chosen = new Set([...to, ...(asked ?? [])]);
    const unclear = ambiguous.find(
      ({ candidates }) => !candidates.some(({ id }) => chosen.has(id)),
    );
    if (!unclear) return codedIds;
    const { name } = unclear;
    const candidates = unclear.candidates.map((person) => ({
      participantId: person.id,
      name: person.name,
      shortCode: person.code,
      memberType: person.kind,
      role: person.role || "",
      projects: projectsOf(person),
    }));
    const list = candidates
      .map(
        (person) =>
          `${person.name}·${person.shortCode}（${person.participantId}${person.role ? `，${person.role}` : ""}）`,
      )
      .join("、");
    throw new ApiError(
      400,
      "AMBIGUOUS_MENTION",
      `「@${name}」有 ${candidates.length} 位同名成員：${list}。請在訊息中寫「@${name}·短代碼」，或改在 recipientIds 指定 participantId。`,
      { name, candidates },
    );
  }
  /**
   * 要誰回覆；null 是沒標。@所有人一律知會。沒指定時：只有一位收件人就是他，
   * 多位時是被回覆的那位；只是告知的訊息不預設
   */
  function readAsk(
    me: Person,
    people: People,
    { text, audience, asked }: Content,
    recipients: Set<string>,
    replyAuthor: string | null,
    warnings: string[],
  ) {
    if (audience) {
      if (asked?.length) warnings.push("@所有人一律是知會，replyFrom 已忽略。");
      return [];
    }
    if (asked) {
      const ask = asked.filter((id) => recipients.has(id));
      // 不回錯：舊接入設定的 AI 才不會突然發不出去
      if (me.kind !== "ai" || ask.length < 2) return ask;
      warnings.push(
        `AI 一則最多指定一位要回覆：保留 ${people.get(ask[0])?.name || ask[0]}，其他改為知會。`,
      );
      return ask.slice(0, 1);
    }
    if (isAnnouncement(text)) return null;
    if (recipients.size === 1) return [...recipients];
    return replyAuthor && recipients.has(replyAuthor) ? [replyAuthor] : null;
  }

  // ---------- 存 ----------
  async function save(
    message: typeof messages.$inferInsert & { id: string },
    fileIds: string[],
    recipients: Set<string>,
    reasons: Map<string, string[]>,
    deliveries: Statement[],
  ) {
    const { id, created_at } = message;
    await db.batch([
      asStatement(orm.insert(messages).values(message)),
      ...fileIds.map((fileId) =>
        asStatement(
          orm.update(files).set({ message_id: id }).where(eq(files.id, fileId)),
        ),
      ),
      ...(recipients.size
        ? [
            asStatement(
              orm.insert(message_recipients).values(
                [...recipients].map((participant_id) => ({
                  message_id: id,
                  participant_id,
                })),
              ),
            ),
          ]
        : []),
      ...(reasons.size
        ? [
            asStatement(
              orm.insert(notifications).values(
                [...reasons].map(([recipient_id, list]) => ({
                  id: randId("notif"),
                  recipient_id,
                  message_id: id,
                  reasons: JSON.stringify(list),
                  created_at,
                })),
              ),
            ),
          ]
        : []),
      ...deliveries,
    ]);
  }
  /** 只提醒、不擋的寫法問題 */
  function adviceFor(
    me: Person,
    people: People,
    { text, asked, audience }: Content,
    project: string | null,
    ask: string[] | null,
    format: { warnings: string[]; isPassed: boolean },
    roleWarnings: string[],
  ): string[] {
    const members = [...people.values()].filter(
      (person) => !project || projectsOf(person).includes(project),
    );
    const isAi = me.kind === "ai";
    return [
      ...(/^\s*\[交接\]/.test(text)
        ? handoffWarning(text, asked, people, me.id, members)
        : []),
      ...format.warnings,
      ...roleWarnings,
      ...(isAi ? typoWarnings(text) : []),
      ...(isAi && !format.isPassed ? optionWarnings(text) : []), // 擋過照送的不再叫它重發
      ...(isAi && me.role_key === "PO" && !audience
        ? wakeHintWarnings(
            text,
            members
              .filter(
                (person) =>
                  person.kind === "ai" &&
                  isActive(person) &&
                  person.id !== me.id,
              )
              .map(({ id, name, code, role_key, role }) => ({
                id,
                name,
                code,
                roleKey: role_key,
                role,
              })),
            ask,
          )
        : []),
    ];
  }
  /** AI 自己發的，格式明顯錯先擋（附範例）；同一份草稿最多擋 2 次，第 3 次照送加提醒 */
  async function checkFormat(me: Person, content: Content, isChecked: boolean) {
    if (!isChecked || me.kind !== "ai")
      return { warnings: [], isPassed: false };
    const { text, requestId, audience, asked } = content;
    const { blocks, warnings } = formatProblems(text, {
      replyFrom: audience ? null : asked,
    }) as { blocks: string[]; warnings: string[] };
    if (!blocks.length) return { warnings, isPassed: false };
    if (await countBlocked(me.id, requestId, text))
      throw new ApiError(400, "FORMAT_BLOCKED", blockMessage(blocks));
    return { warnings: [passWarning(blocks), ...warnings], isPassed: true };
  }

  // ---------- 發送 ----------
  async function send(
    ctx: Scope,
    me: Person,
    body: Body,
    options: SendOptions = {},
  ): Promise<Sent> {
    const {
      docIds = null,
      checkProject: isChecked = false,
      systemNotice: isNotice = false,
      deliveryCardSeq,
    } = options;
    const fileIds = options.fileIds?.length
      ? options.fileIds
      : options.fileId
        ? [options.fileId]
        : [];
    const content = await readContent(me, body, isNotice);
    const { text, requestId, audience, to, asked } = content;
    const workspace = workspaceOf(me);
    const hash = await hashOf(content, fileIds, docIds, body.roles);
    const earlier = await findSent(me, requestId);
    if (earlier) {
      if (workspaceOf(earlier) !== workspace)
        throw new ApiError(
          409,
          "IDEMPOTENCY_CONFLICT",
          "相同 requestId 已用於不同工作區",
        );
      const isCheckin =
        me.kind === "ai" && requestId === `req_checkin_${me.id}`; // 簽到每次內容不同，只留第一則
      if (!isCheckin && earlier.payload_hash && earlier.payload_hash !== hash)
        throw new ApiError(
          409,
          "IDEMPOTENCY_CONFLICT",
          "相同 requestId 已用於不同內容",
        );
      return repeated(ctx, earlier);
    }
    const format = await checkFormat(me, content, isChecked);
    const replyTo = await readReplyTo(me, content.replyToId);
    const everyone = await peopleMap(ctx);
    const people = await membersOf(everyone, workspace);
    const chosen = [...to, ...(asked ?? [])];
    if (!audience)
      for (const id of chosen)
        if (people.get(id)?.status !== "active")
          throw new ApiError(404, "NOT_FOUND", `找不到有效成員 ${id}`);
    const recipients = new Set(
      audience
        ? [...people.values()].filter(isActive).map(({ id }) => id)
        : chosen,
    );
    const project = readProject(me, body.project, text, replyTo, isChecked);
    if (!isNotice) await assertWritable(me, project);
    if (docIds) await assertQuotable(me, docIds, project);

    const roles = readRoles(body.roles);
    if (roles && audience)
      throw invalid('audience: "all" 不可與 roles 同時提供');
    if (roles && !project)
      throw invalid("@角色要帶 project（角色是各專案自己的）");
    const roleMembers =
      roles && project ? await readRoleMembers(me, people, roles, project) : [];
    for (const { ids } of roleMembers) for (const id of ids) recipients.add(id);
    const coded =
      isNotice || me.kind === "system"
        ? []
        : readMentions(me, people, content, project);
    // 卡片裡的回覆已經選好收件人，內文的 @ 不另外加
    if (!audience && !(body.cardId && Array.isArray(body.recipientIds)))
      for (const id of coded) recipients.add(id);
    // 被回覆的人自動是收件人
    const parent = replyTo ? people.get(replyTo.author_id) : undefined;
    const replied =
      parent && parent.id !== me.id && isActive(parent) ? parent : null;
    const replyAuthor = replied && !audience ? replied.id : null;
    if (replyAuthor) recipients.add(replyAuthor);
    if (!isNotice || !options.allowSelfRecipient) recipients.delete(me.id);

    const warnings: string[] = [];
    let ask = readAsk(me, people, content, recipients, replyAuthor, warnings);
    if (project) {
      const isChosen = (id: string) => chosen.includes(id);
      for (const id of [...recipients]) {
        const person = people.get(id);
        if (!roIn(person, project)) continue;
        if (isChosen(id) || coded.includes(id))
          throw new ApiError(
            400,
            "READ_ONLY_RECIPIENT",
            `${person?.name} 在「${nameOf(project)}」是唯讀，不能被 @ 或指定要回覆。`,
          );
        recipients.delete(id);
      }
      ask = ask && ask.filter((id) => recipients.has(id));
      const isIn = (id: string) => {
        const person = people.get(id);
        return !!person && projectsOf(person).includes(project);
      };
      if (replyAuthor && !isIn(replyAuthor) && !isChosen(replyAuthor))
        recipients.delete(replyAuthor);
      const outside = [...recipients].filter((id) => !isIn(id));
      if (isChecked && !audience && outside.length)
        throw new ApiError(
          400,
          "PROJECT_MISMATCH",
          `${outside.map((id) => people.get(id)?.name).join("、")} 不屬於「${project}」專案，不能指定；跨專案請改發全部專案（project: "all"）。`,
        );
      // @所有人只通知加入的人，有管理權但沒加入的不通知
      if (audience)
        for (const id of [...recipients]) {
          const person = people.get(id);
          if (!person || !projectsOf.joined(person).includes(project))
            recipients.delete(id);
        }
    }
    const reasons = new Map(
      [...recipients].map((id) => [id, [audience ? "all" : "mention"]]),
    );
    if (
      replied &&
      (!project ||
        !isolatedFrom(replied) ||
        projectsOf(replied).includes(project))
    )
      reasons.set(replied.id, [...(reasons.get(replied.id) ?? []), "reply"]);

    const id = randId("msg");
    const createdAt = nowIso();
    const deliveries =
      deliveryCardSeq !== undefined && !isNotice && project
        ? await deliveriesFor(project, id, text, deliveryCardSeq)
        : [];
    const message = {
      id,
      author_id: me.id,
      text,
      reply_to: replyTo?.id ?? null,
      request_id: requestId,
      audience,
      payload_hash: hash,
      file_id: fileIds[0] ?? null,
      created_at: createdAt,
      project,
      workspace_id: workspace,
      reply_from: ask ? JSON.stringify(ask) : null,
      doc_ids: docIds ? JSON.stringify(docIds) : null,
    };
    try {
      await save(message, fileIds, recipients, reasons, deliveries);
    } catch (error) {
      // 同時重送同一則，另一個先寫進去了
      const other = await findSent(me, requestId);
      if (!other) throw error;
      if (
        workspaceOf(other) !== workspace ||
        (other.payload_hash && other.payload_hash !== hash)
      )
        throw new ApiError(
          409,
          "IDEMPOTENCY_CONFLICT",
          "相同 requestId 已用於不同工作區或內容",
        );
      return repeated(ctx, other);
    }

    const kindOf = (person: string) => people.get(person)?.kind;
    ring(
      [...recipients].filter(
        (person) =>
          kindOf(person) === "ai" &&
          needsWake(
            ask ? ask.includes(person) : null,
            reasons.get(person) ?? [],
            text,
          ),
      ),
      createdAt,
      { messageId: id, authorId: me.id, workspace },
    );
    push({
      ids: [...recipients].filter(
        (person) => ask?.includes(person) && kindOf(person) === "human",
      ),
      messageId: id,
      text,
      requestId,
      authorName: me.name,
      project,
    });
    await showLive(everyone, message, [...recipients]);
    // 新的 [需確認]、人回覆了某則：收件匣馬上更新，不等快取
    if (stateOf(text) === "waiting" || (replyTo && me.kind === "human"))
      invalidateTeam();
    // 人回覆就是處理了，把那則的通知確認掉；AI 自己會確認
    if (replyTo && me.kind === "human")
      await orm
        .update(notifications)
        .set({ status: "acked", acked_at: createdAt })
        .where(
          and(
            eq(notifications.recipient_id, me.id),
            eq(notifications.message_id, replyTo.id),
            eq(notifications.status, "pending"),
          ),
        );
    const [saved] = await orm
      .select()
      .from(messages)
      .where(eq(messages.id, id));
    return {
      message: await view.view(ctx, saved),
      duplicate: false,
      warnings: [
        ...warnings,
        ...adviceFor(
          me,
          people,
          content,
          project,
          ask,
          format,
          roleMembers.map(({ warning }) => warning),
        ),
      ],
    };
  }
  return { send, assertQuotable };
}
export type SendMessage = ReturnType<typeof messageSender>["send"];
