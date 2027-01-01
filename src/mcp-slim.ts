// 訊息和通知給 AI 的精簡版：回傳會進 AI 的上下文，之後每次呼叫都重讀。只在 MCP 這層挑欄位，REST 不變
interface Named {
  participantId?: string;
  name?: string;
  shortCode?: string | null;
}
interface Attached {
  name: string;
  available: boolean;
}
type File = Attached & { fileId: string };
export interface FullMessage {
  messageId: string;
  sequence: number;
  author?: Named | null;
  byPlatform?: boolean;
  audience?: string | null;
  recipients?: (Named & { ask?: boolean })[];
  replyToMessageId?: string | null;
  project?: string | null;
  file?: File | null;
  files?: File[];
  docs?: (Attached & { docId: string })[];
  createdAt: string;
  text: string;
  truncated?: boolean;
  /** [需確認] 被人標成已處理（未回覆）＝暫緩 */
  resolution?: unknown;
}
interface FullNotification {
  notificationId: string;
  messageId: string;
  sender?: Named | null;
  ask: boolean | null;
  wake: boolean;
  responseItem?: { id: string; category: string; source: unknown };
  reasons?: string[];
  dm?: boolean;
  project?: string | null;
  hint?: string;
  preview: string;
}

/** 前後文每則、合計的字數上限 */
export const CTX_CHARS = 300;
export const CTX_TOTAL = 6000;
export const HIST_CHARS = 200;
export const LINE_CHARS = 60;

function cut(value: unknown, max: number) {
  const text = String(value ?? "");
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
const oneLine = (text: string) =>
  cut(
    String(text ?? "")
      .replace(/\s+/g, " ")
      .trim(),
    LINE_CHARS,
  );
function who(person: Named | null | undefined) {
  if (!person) return "?";
  const { name, shortCode } = person;
  return shortCode ? `${name}（${shortCode}）` : name || "?";
}
const senderOf = ({ byPlatform, author }: FullMessage) =>
  byPlatform ? `平台（${who(author)} 的操作觸發）` : who(author);
const resolutionOf = ({ resolution }: FullMessage) =>
  resolution ? { resolution } : {};

function receiversOf({ audience, recipients }: FullMessage) {
  if (audience === "all") return { to: "所有人" };
  if (!recipients?.length) return {};
  return {
    to: recipients
      .map(({ name, ask }) => `${name}${ask ? "（要回覆）" : ""}`)
      .join("、"),
  };
}
const shownFile = ({ fileId, name, available }: File) => ({
  fileId,
  name,
  available,
});
/** 全文 */
export function slimMessage(message: FullMessage) {
  const { replyToMessageId, project, file, files, docs, truncated } = message;
  return {
    messageId: message.messageId,
    seq: message.sequence,
    from: senderOf(message),
    fromId: message.author?.participantId,
    ...receiversOf(message),
    ...(replyToMessageId ? { replyTo: replyToMessageId } : {}),
    ...(project ? { project } : {}),
    ...(file ? { file: shownFile(file) } : {}),
    // 一則掛好幾個檔時列出全部；file 仍是第一個，舊版照讀
    ...(files && files.length > 1 ? { files: files.map(shownFile) } : {}),
    ...(docs?.length
      ? {
          docs: docs.map(({ docId, name, available }) => ({
            docId,
            name,
            available,
          })),
        }
      : {}),
    at: message.createdAt,
    text: message.text,
    ...(truncated ? { truncated: true } : {}),
    ...resolutionOf(message),
  };
}
const inOneLine = (message: FullMessage) => ({
  messageId: message.messageId,
  from: senderOf(message),
  line: oneLine(message.text),
  ...resolutionOf(message),
});

/** 找我的（有通知、指定我、@所有人）給全文，其他一行；自己發的只計數。已經有全文的通知不再附 preview */
export function slimInbox(
  notices: FullNotification[],
  messages: FullMessage[],
  me: string | undefined,
) {
  const noticed = new Set(notices.map(({ messageId }) => messageId));
  const others = messages.filter(({ author }) => author?.participantId !== me);
  const isForMe = ({ messageId, audience, recipients }: FullMessage) =>
    noticed.has(messageId) ||
    audience === "all" ||
    !!recipients?.some(({ participantId }) => participantId === me);
  const withText = new Set(
    others
      .filter((message) => isForMe(message) && message.text !== undefined)
      .map(({ messageId }) => messageId),
  );
  const shownNotice = (notice: FullNotification) => {
    const { messageId, responseItem: item, reasons, project, hint } = notice;
    const isMention = reasons?.length === 1 && reasons[0] === "mention";
    return {
      notificationId: notice.notificationId,
      messageId,
      from: who(notice.sender),
      fromId: notice.sender?.participantId,
      ask: notice.ask,
      wake: notice.wake,
      ...(item
        ? {
            responseItem: {
              id: item.id,
              category: item.category,
              source: item.source,
            },
          }
        : {}),
      ...(isMention ? {} : { reasons }),
      ...(notice.dm ? { dm: true } : {}),
      ...(project ? { project } : {}),
      ...(hint ? { hint } : {}),
      ...(withText.has(messageId) ? {} : { preview: notice.preview }),
    };
  };
  const skippedMine = messages.length - others.length;
  return {
    notifications: notices.map(shownNotice),
    messages: others.map((message) =>
      isForMe(message) ? slimMessage(message) : inOneLine(message),
    ),
    ...(skippedMine ? { skippedMine } : {}),
  };
}
/** 前後文：每則截短，合計太長就從離目標最遠的開始省略 */
export function slimContext(items: FullMessage[], target: string) {
  const at = items.findIndex(({ messageId }) => messageId === target);
  const rows = items
    .map((message, i) => ({
      i,
      distance: Math.abs(i - at),
      shown: {
        messageId: message.messageId,
        from: senderOf(message),
        at: message.createdAt,
        text: cut(message.text, CTX_CHARS),
      },
    }))
    .filter(({ i }) => i !== at);
  const nearest = rows.toSorted((a, b) => a.distance - b.distance || a.i - b.i);
  let total = 0;
  const end = nearest.findIndex(
    ({ shown }) => (total += shown.text.length) > CTX_TOTAL,
  );
  const kept = end < 0 ? nearest : nearest.slice(0, end);
  return {
    context: kept.toSorted((a, b) => a.i - b.i).map(({ shown }) => shown),
    ...(kept.length < rows.length
      ? { omitted: rows.length - kept.length }
      : {}),
  };
}
export function slimHistory(message: FullMessage) {
  const { text } = message;
  return {
    messageId: message.messageId,
    seq: message.sequence,
    from: senderOf(message),
    at: message.createdAt,
    text: cut(text, HIST_CHARS),
    ...(text?.length > HIST_CHARS ? { textLength: text.length } : {}),
    ...resolutionOf(message),
  };
}
export interface Posted {
  messageId: string;
  sequence: number;
  cardLinked?: boolean;
  cardStatus?: unknown;
  cardClaim?: unknown;
  cardWaiting?: unknown;
  warnings?: unknown[];
}
/** 發文的結果。200 是重複送，原本那則已經在了 */
export function slimPost(body: Posted, status: number) {
  const { cardLinked, cardStatus, cardClaim, cardWaiting, warnings } = body;
  return {
    messageId: body.messageId,
    sequence: body.sequence,
    ...(status === 200 ? { duplicate: true } : {}),
    ...(cardLinked !== undefined ? { cardLinked } : {}),
    ...(cardStatus ? { cardStatus } : {}),
    ...(cardClaim ? { cardClaim } : {}),
    ...(cardWaiting ? { cardWaiting } : {}),
    ...(warnings?.length ? { warnings } : {}),
  };
}
