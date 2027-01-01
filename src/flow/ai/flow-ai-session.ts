// 跟 AI 討論流程的對話，每人每專案一份，存在 app_settings；專案每天的用量也在這裡
import { and, notIlike, or, sql } from "drizzle-orm";
import type { Person } from "../../api.ts";
import { isSetting } from "../../app-settings.ts";
import type { Orm } from "../../db/client.ts";
import { app_settings } from "../../db/schema.ts";
import type { AttachedFile } from "./flow-ai-prompt.ts";
import type { ProposedStep } from "./flow-ai-proposal.ts";
import { readSetting } from "../../access/permission-lists.ts";

const KEEP_MESSAGES = 200;
const TAIPEI_OFFSET_MS = 8 * 3_600_000;

/** 流程走完，請人選母卡時接哪條流程 */
export interface NextFlow {
  flowId?: string;
  flow: string;
  how: "pick";
  title?: string;
}
/** 這條以外的流程，和現在走完之後接哪條 */
export interface AfterStage {
  flows: { id: string; name: string }[];
  next: NextFlow | null;
}
/** AI 提的流程，只是草稿；人放進畫面再存才算 */
export interface Proposal {
  steps: ProposedStep[];
  why: string;
  /** 不能用、拿掉的 */
  dropped: string[];
  /** 要人再選一次的 */
  reselect: string[];
  warnings: string[];
  next?: NextFlow;
}
export interface Message {
  from: "me" | "ai";
  at: string;
  text: string;
  /** 附檔的名稱 */
  files?: string[];
  /** 本機 AI 的名字 */
  name?: string;
  options?: string[];
  proposal?: Proposal;
  /** 提流程那一則，之後給 AI 看的是這句 */
  memo?: string;
  /** 模型只回字，沒有用工具 */
  plain?: boolean;
  /** 平台寫的，例如取消等候 */
  note?: boolean;
}
export interface Session {
  id: string;
  turns: number;
  tokens: number;
  messages: Message[];
  at: string;
  /** 在討論哪條流程；沒寫是預設那條 */
  flowId?: string | null;
  files?: AttachedFile[];
  /** 在等哪隻本機 AI 回 */
  wait?: { id: string; aiId: string; name: string; at: string };
  /** 雲端模型還在回，到這個時間為止不能再說 */
  busyUntil?: number;
  /** 放進畫面時流程是第幾版、放的是哪一份提案、後來存成第幾版 */
  imported?: number;
  importedProposal?: string;
  savedRevision?: number;
}
/** 重新開始之後留下的舊對話，能改流程的人都看得到 */
export interface PastSession extends Session {
  owner: string;
  ownerName: string;
}
/** 資料庫裡的一份，連同原本的文字：改之前用文字確認沒被別人先改 */
export interface Saved<Content = Session> {
  key: string;
  text: string;
  session: Content;
}
export interface Usage {
  day: string;
  tokens: number;
  calls: number;
}

/** 最後一份提案的代號：第一步的 id */
export const proposalIdOf = ({ messages }: Session) =>
  messages.findLast(({ proposal }) => proposal)?.proposal?.steps[0]?.id;
/** 只留最近的幾則，提案只留最後一份，不然設定會越存越大 */
export function trimMessages(messages: Message[]): Message[] {
  const kept = messages.slice(-KEEP_MESSAGES);
  const last = kept.findLastIndex(({ proposal }) => proposal);
  return kept.map((message, i) =>
    message.proposal && i < last
      ? { ...message, proposal: undefined }
      : message,
  );
}
/** 舊的提案存了現在不再提醒的句子（退回沒有上限），讀的時候略過，不改資料 */
function visibleMessage(message: Message): Message {
  const { proposal } = message;
  if (!proposal?.warnings?.length) return message;
  const warnings = proposal.warnings.filter(
    (warning) => !warning.endsWith("」退回沒寫最多幾次，可能一直來回"),
  );
  return { ...message, proposal: { ...proposal, warnings } };
}
/** 給畫面的：附檔只給名稱和字數，等候的代號不給 */
export const publicSession = (session: Session) => {
  const { id, turns, tokens, messages, files, wait } = session;
  return {
    id,
    turns,
    tokens,
    messages: messages.map(visibleMessage),
    ...(files?.length
      ? {
          files: files.map(({ name, text }) => ({ name, chars: text.length })),
        }
      : {}),
    ...(wait
      ? { wait: { aiId: wait.aiId, name: wait.name, at: wait.at } }
      : {}),
  };
};

// ---------- 存在哪 ----------
export const sessionKey = (project: string, { id }: Pick<Person, "id">) =>
  `flowAi:${project}:${id}`;
const pastPrefix = (project: string) =>
  `flowAiPast:${encodeURIComponent(project)}:`;
export const pastKey = (project: string, id: unknown) =>
  `${pastPrefix(project)}${id}`;
const usageKey = (project: string) => `flowAiUse:${project}`;

const { key: savedKey } = app_settings;
const startsWith = (prefix: string) =>
  sql`substr(${savedKey}, 1, ${[...prefix].length}) = ${prefix}`;
/** 這個專案的舊對話 */
export const isPast = (project: string) => startsWith(pastPrefix(project));
/** 這個專案全部的對話，包含正在談的。專案代號可能是另一個的開頭，所以後面不能再有「:」 */
export function isInProject(project: string) {
  const prefix = sessionKey(project, { id: "" });
  const rest = sql`substr(${savedKey}, ${[...prefix].length + 1})`;
  return or(isPast(project), and(startsWith(prefix), notIlike(rest, "%:%")));
}

export interface SessionDeps {
  orm: Orm;
  randId(prefix: string, length?: number): string;
  nowIso(): string;
  getJson<Value>(key: string): Promise<Value | null>;
  setJson(key: string, value: unknown): Promise<unknown>;
}
export function sessionStore({
  orm,
  randId,
  nowIso,
  getJson,
  setJson,
}: SessionDeps) {
  const fresh = (): Session => ({
    id: randId("fai", 12),
    turns: 0,
    tokens: 0,
    messages: [],
    at: nowIso(),
  });
  async function read<Content = Session>(
    key: string,
  ): Promise<Saved<Content> | null> {
    const text = await readSetting(orm, key);
    return text === undefined ? null : { key, text, session: JSON.parse(text) };
  }
  /** 跟讀到的一樣才改。回傳有沒有改成 */
  async function replace(
    { key, text }: Pick<Saved, "key" | "text">,
    next: Session,
  ) {
    const changed = await orm
      .update(app_settings)
      .set({ value: JSON.stringify(next) })
      .where(isSetting(key, text))
      .returning({ key: savedKey });
    return changed.length > 0;
  }
  /** 還沒有才新增。回傳有沒有存成 */
  async function create(key: string, session: Session) {
    const added = await orm
      .insert(app_settings)
      .values({ key, value: JSON.stringify(session) })
      .onConflictDoNothing({ target: savedKey })
      .returning({ key: savedKey });
    return added.length > 0;
  }
  const today = () =>
    new Date(Date.now() + TAIPEI_OFFSET_MS).toISOString().slice(0, 10);
  /** 專案今天（台灣時間）用了多少 */
  async function usageOf(project: string): Promise<Usage> {
    const usage = await getJson<Usage>(usageKey(project));
    return usage?.day === today()
      ? usage
      : { day: today(), tokens: 0, calls: 0 };
  }
  return {
    fresh,
    read,
    replace,
    create,
    usageOf,
    /** 正在談的；沒有或壞掉是 null */
    find: (project: string, me: Pick<Person, "id">) =>
      getJson<Session>(sessionKey(project, me)),
    findPast: (project: string, id: string) =>
      getJson<PastSession>(pastKey(project, id)),
    countPast: (project: string) => orm.$count(app_settings, isPast(project)),
    async addUsage(project: string, used: number) {
      const { day, tokens, calls } = await usageOf(project);
      await setJson(usageKey(project), {
        day,
        tokens: tokens + used,
        calls: calls + 1,
      });
    },
  };
}
export type SessionStore = ReturnType<typeof sessionStore>;
