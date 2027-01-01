// 跟 AI 說一句：能不能說、附檔加進對話、先佔住這份對話。跟雲端模型、本機 AI 談都用同一套
import { ApiError, type Person } from "../../api.ts";
import { FLOW_AI_LIMITS, type AttachedFile } from "./flow-ai-prompt.ts";
import {
  sessionKey,
  type Message,
  type Saved,
  type Session,
  type SessionStore,
} from "./flow-ai-session.ts";

type Body = Record<string, unknown> | null;
/** 這次要說的一句 */
export interface Turn {
  key: string;
  /** 還沒存過是 null */
  saved: Saved | null;
  session: Session;
}
export type Held = Pick<Saved, "key" | "text">;

export const stale = (message = "這段討論已結束，請開一段新的") =>
  new ApiError(409, "STALE_CONVERSATION", message);
const busy = (message = "AI 還在回上一句，等一下") =>
  new ApiError(409, "BUSY", message);

/** 畫面上的對話已經不是現在這一份 */
export function assertCurrent(body: Body, session: Session) {
  if (body?.sessionId && body.sessionId !== session.id) throw stale();
}
function assertFree({ wait, busyUntil, turns }: Session) {
  if (wait) throw busy(`還在等 ${wait.name} 回，先取消再換`);
  if (busyUntil && busyUntil > Date.now()) throw busy();
  if (turns >= FLOW_AI_LIMITS.turns)
    throw new ApiError(
      409,
      "TURN_LIMIT",
      `這次對話已經 ${FLOW_AI_LIMITS.turns} 輪，按「重新開始」再談`,
    );
}
/** 對話的附檔加上新的；同名的換掉。沒有附檔就不帶 */
export function withFiles(
  { files: before = [] }: Session,
  added: AttachedFile[],
): Pick<Session, "files"> {
  const isReplaced = ({ name }: AttachedFile) =>
    added.some((file) => file.name === name);
  const files = [...before.filter((file) => !isReplaced(file)), ...added];
  const length = files.reduce((sum, { text }) => sum + text.length, 0);
  const { files: most, allChars } = FLOW_AI_LIMITS;
  if (files.length > most || length > allChars)
    throw new ApiError(
      409,
      "FILES_LIMIT",
      `一次對話最多 ${most} 個檔、合計 ${allChars} 字；按「重新開始」會清掉附檔`,
    );
  return files.length ? { files } : {};
}
export const humanMessage = (
  text: string,
  files: AttachedFile[],
  at: string,
): Message => ({
  from: "me",
  at,
  text,
  ...(files.length ? { files: files.map(({ name }) => name) } : {}),
});

export const flowAiTurns = (sessions: SessionStore) => ({
  /** 讀現在的對話，確認可以再說一句 */
  async start(
    project: string,
    me: Pick<Person, "id">,
    body: Body,
  ): Promise<Turn> {
    const key = sessionKey(project, me);
    const saved = await sessions.read(key);
    const session = saved?.session ?? sessions.fresh();
    assertCurrent(body, session);
    assertFree(session);
    return { key, saved, session };
  },
  /** 先佔住：同一份對話一次只有一句在跑 */
  async hold({ key, saved }: Turn, next: Session): Promise<Held> {
    const isHeld = saved
      ? await sessions.replace(saved, next)
      : await sessions.create(key, next);
    if (!isHeld) throw busy();
    return { key, text: JSON.stringify(next) };
  },
});
export type FlowAiTurns = ReturnType<typeof flowAiTurns>;
