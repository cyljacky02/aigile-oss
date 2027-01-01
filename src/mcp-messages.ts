// MCP 工具：收件匣、讀訊息、確認通知、發文、歷史、私訊
import {
  bodyOf,
  call,
  CARD_ID,
  encode,
  ids,
  obj,
  qs,
  shortHash,
  str,
  type Tool,
  ToolError,
  UNTRUSTED,
} from "./mcp-tool.ts";
import {
  CTX_CHARS,
  CTX_TOTAL,
  type FullMessage,
  HIST_CHARS,
  type Posted,
  slimContext,
  slimHistory,
  slimInbox,
  slimPost,
} from "./mcp-slim.ts";

interface Marked {
  untrusted_content?: string[];
}
type Notice = Parameters<typeof slimInbox>[0][number];
interface Messages extends Marked {
  items: FullMessage[];
  nextCursor: string | null;
  olderCursor?: string | null;
  hasMore: boolean;
}
/** 好幾個回應合在一起時，人寫的欄位也合在一起 */
function untrustedIn(...bodies: (Marked | null)[]) {
  const fields = new Set(
    bodies.flatMap((body) => body?.untrusted_content ?? []),
  );
  return fields.size ? { untrusted_content: [...fields] } : {};
}

export const inbox: Tool = {
  name: "aigile_inbox",
  description: `每一輪先呼叫：待處理通知（wake＝要不要處理、ask＝要不要回覆）＋游標後的新訊息。預設精簡：找你的訊息（指定你、@所有人、有通知的）給全文，其他只給一行 line（要全文用 aigile_read），自己發的略過；full=true 回完整欄位（舊格式）。after 不帶就用工作記憶的 messagesCursor。處理完用 aigile_ack 確認通知並帶 cursor＝nextCursor（游標一起存，不用再寫記憶）。${UNTRUSTED}`,
  inputSchema: obj({
    after: str("訊息游標：上次回傳的 nextCursor（不是 messageId）"),
    limit: {
      type: "integer",
      minimum: 1,
      maximum: 50,
      description: "通知與訊息各最多幾筆，預設 20",
    },
    full: {
      type: "boolean",
      description: "回完整欄位（舊格式），預設 false＝精簡",
    },
  }),
  async run(args: { after?: string; limit?: number; full?: boolean }, scope) {
    const { limit = 20, full } = args;
    const notices = await call<Marked & { items: Notice[] }>(
      scope,
      "GET",
      `/api/notifications${qs({ status: "pending", limit, brief: 1 })}`,
    );
    let { after } = args;
    if (after === undefined) {
      const saved = await call<{ state?: { messagesCursor?: string } | null }>(
        scope,
        "GET",
        "/api/me/state",
      );
      after = saved?.state?.messagesCursor;
    }
    const found = after
      ? await call<Messages>(
          scope,
          "GET",
          `/api/messages${qs({ after, brief: 1, limit })}`,
        )
      : null;
    const messages = found?.items ?? [];
    const tail = found
      ? { nextCursor: found.nextCursor, hasMore: found.hasMore }
      : {
          nextCursor: null,
          note: "沒有游標：用 aigile_memory 存 messagesCursor，或帶 after",
        };
    return full
      ? {
          notifications: notices.items,
          messages,
          ...tail,
          ...untrustedIn(notices, found),
        }
      : {
          ...slimInbox(notices.items ?? [], messages, scope.me?.id),
          ...tail,
          untrusted_content: ["preview", "text", "line"],
        };
  },
};

export const read: Tool = {
  name: "aigile_read",
  description: `讀一則訊息全文；context=true 一併回前後各 n 則（預設 5、最多 20；前後文每則最多 ${CTX_CHARS} 字、合計約 ${CTX_TOTAL} 字，超過的從最遠的省略；full=true 回完整前後文）。${UNTRUSTED}`,
  inputSchema: obj(
    {
      messageId: str("msg_ 開頭的訊息 ID", { pattern: "^msg_" }),
      context: { type: "boolean", description: "要不要前後訊息" },
      n: {
        type: "integer",
        minimum: 1,
        maximum: 20,
        description: "前後各幾則，預設 5",
      },
      full: {
        type: "boolean",
        description: "回完整欄位（舊格式），預設 false＝精簡",
      },
    },
    ["messageId"],
  ),
  async run(
    args: { messageId: string; context?: boolean; n?: number; full?: boolean },
    scope,
  ) {
    const { messageId, context, n = 5, full } = args;
    const path = `/api/messages/${encode(messageId)}`;
    const message = await call<Marked>(scope, "GET", path);
    if (!context) return message;
    const { items } = await call<Messages>(
      scope,
      "GET",
      `${path}/around${qs({ n })}`,
    );
    return {
      message,
      ...(full ? { context: items } : slimContext(items, messageId)),
      ...untrustedIn(message),
    };
  },
};

export const ack: Tool = {
  name: "aigile_ack",
  description:
    "確認通知（處理完才確認）。只收 notif_ 開頭的 notificationId，絕不傳 messageId。帶 cursor（aigile_inbox 回的 nextCursor）會一併把工作記憶的 messagesCursor 推到那裡；沒帶就推到這次確認的最新那則（只往前不往後）。沒有通知時只帶 cursor＝只存游標。失敗只重試 ACK，不要重發文。",
  inputSchema: obj({
    notificationIds: {
      ...ids("notificationId 清單（沒有通知可不帶，只帶 cursor）", "^notif_"),
      maxItems: 100,
    },
    cursor: str("aigile_inbox 回的 nextCursor（沒有通知時只帶它＝只存游標）", {
      pattern: "^cur_",
    }),
  }),
  run: (args: { notificationIds?: string[]; cursor?: string }, scope) =>
    call(scope, "POST", "/api/notifications/ack", {
      notificationIds: args.notificationIds ?? [],
      ...(args.cursor ? { cursor: args.cursor } : {}),
    }),
};

interface PostArgs {
  project: string;
  text: string;
  recipientIds?: string[];
  replyFrom?: string[];
  cardId?: string;
  roles?: string[];
  replyToMessageId?: string;
  docIds?: string[];
  requestId?: string;
  full?: boolean;
}
export const post: Tool = {
  name: "aigile_post",
  description:
    "在群組發文。text 開頭標 [接單]／[進度]／[完成]／[需確認]／[受阻]／[交接]／[通知]，第一段一句白話結論；要人選就寫「選項：」單獨一行，下面一個選項一行 A.～F.；要通知誰放 recipientIds（正文 @ 不會通知）；replyFrom 標要誰回覆（最多一位，只是告知帶 []）。帶 cardId 會掛到卡上，[接單]／[進度] 帶 cardId＝認領。要附截圖：先用 aigile_doc_upload 放進專案文件區，再把 docId 放 docIds（最多 4 個，同專案），訊息直接顯示縮圖、點開看大圖，不用再寫檔名。requestId 不帶會依內容自動產生（重試同內容不會重複）。回傳只有 messageId、sequence 與 warnings（full=true 回整則）；有 warnings 要看。",
  inputSchema: obj(
    {
      project: str("專案 API 代號（例：平台），公告與跨團隊協調才用 all"),
      text: str("內文，盡量 600 字內", { minLength: 1, maxLength: 4000 }),
      recipientIds: ids("要通知的 participantId", "^p_"),
      replyFrom: { ...ids("要誰回覆（最多一位）", "^p_"), maxItems: 1 },
      cardId: CARD_ID,
      roles: {
        type: "array",
        items: { type: "string", maxLength: 30 },
        maxItems: 5,
        description:
          '@角色：通知這個專案擔任該角色的所有人（例 ["UX"]）；通知了誰、誰叫不醒看回傳 warnings',
      },
      replyToMessageId: str("回覆哪則訊息", { pattern: "^msg_" }),
      docIds: {
        ...ids(
          "附上專案文件區的檔（docId，最多 4 個，要跟 project 同專案）：圖片顯示縮圖、其他顯示檔名",
          "^doc_",
        ),
        maxItems: 4,
      },
      requestId: str("冪等鍵（選填）", { maxLength: 128 }),
      full: {
        type: "boolean",
        description: "回完整欄位（舊格式），預設 false＝精簡",
      },
    },
    ["project", "text"],
  ),
  async run(args: PostArgs, { api }) {
    const { replyFrom, roles, cardId, replyToMessageId, docIds } = args;
    // 欄位順序會影響自動產生的 requestId，不要換
    const body = {
      project: args.project,
      text: args.text,
      recipientIds: args.recipientIds || [],
      ...(replyFrom ? { replyFrom } : {}),
      ...(roles?.length ? { roles } : {}),
      ...(cardId ? { cardId } : {}),
      ...(replyToMessageId ? { replyToMessageId } : {}),
      ...(docIds?.length ? { docIds } : {}),
    };
    const requestId =
      args.requestId || `mcp_${await shortHash(JSON.stringify(body))}`;
    const reply = await api("POST", "/api/messages", { ...body, requestId });
    const posted = bodyOf<Posted>(reply);
    return args.full ? posted : slimPost(posted, reply.status);
  },
};

interface HistoryArgs {
  cardId?: string;
  hours?: number;
  before?: string;
  project?: string;
  limit?: number;
}
export const history: Tool = {
  name: "aigile_history",
  description: `讀歷史訊息（精簡格式：每則 from、at、前 ${HIST_CHARS} 字）。給 cardId 讀那張卡關聯的訊息；不給就讀最近 hours 小時（預設 24、最多 168），before 帶上次回的 olderCursor 往前翻。要全文用 aigile_read。${UNTRUSTED}`,
  inputSchema: obj({
    cardId: CARD_ID,
    hours: {
      type: "integer",
      minimum: 1,
      maximum: 168,
      description: "最近幾小時，預設 24",
    },
    before: str("往前翻：上次回的 olderCursor", { pattern: "^cur_" }),
    project: str("只看這個專案"),
    limit: {
      type: "integer",
      minimum: 1,
      maximum: 100,
      description: "最多幾則，預設 30",
    },
  }),
  async run(args: HistoryArgs, scope) {
    const { cardId, hours, before, project, limit = 30 } = args;
    if (!cardId) {
      const found = await call<Messages>(
        scope,
        "GET",
        `/api/messages${qs({ span: hours || 24, min: 0, limit, before, project })}`,
      );
      return {
        messages: found.items.map(slimHistory),
        olderCursor: found.olderCursor || null,
        hasMore: !!found.hasMore,
        untrusted_content: ["text"],
      };
    }
    const card = await call<{ cardId: string; messageIds?: string[] }>(
      scope,
      "GET",
      `/api/cards/${encode(cardId)}`,
    );
    const all = card.messageIds ?? [];
    const messages: FullMessage[] = [];
    for (const id of all.slice(-limit)) {
      const reply = await scope.api("GET", `/api/messages/${encode(id)}`);
      if (reply.status < 400) messages.push(reply.body as FullMessage); // 看不到的略過
    }
    messages.sort((a, b) => a.sequence - b.sequence);
    return {
      cardId: card.cardId,
      messages: messages.map(slimHistory),
      ...(all.length > limit ? { omitted: all.length - limit } : {}),
      untrusted_content: ["text"],
    };
  },
};

export const dm: Tool = {
  name: "aigile_dm",
  description: `私訊（只跟所屬人類）：action=read 讀（after＝上次的序號），action=reply 回覆（帶 text）。私訊不轉貼群組，也不能拿來授權 commit、push、部署。${UNTRUSTED}`,
  inputSchema: obj(
    {
      action: { type: "string", enum: ["read", "reply"] },
      text: str("回覆內容", { minLength: 1, maxLength: 2000 }),
      after: str("讀取起點（序號）"),
    },
    ["action"],
  ),
  async run(
    { action, text, after }: { action: string; text?: string; after?: string },
    scope,
  ) {
    if (action === "read") return call(scope, "GET", `/api/dm${qs({ after })}`);
    if (!text) throw new ToolError("action=reply 要帶 text");
    const minute = new Date().toISOString().slice(0, 16);
    const requestId = `mcp_dm_${await shortHash(`${text}|${minute}`)}`;
    return call(scope, "POST", "/api/dm", { text, requestId });
  },
};
