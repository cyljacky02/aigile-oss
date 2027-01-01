// MCP 工具：讀卡、查卡、建卡、改卡、交接
import {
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
import { slimCard, slimCardList } from "./slim.ts";

const pathOf = (cardId: string) => `/api/cards/${encode(cardId)}`;

export const cardGet: Tool = {
  name: "aigile_card_get",
  description: `讀一張卡：最前面是 claim（誰在做）與 handover（上一棒交接四欄）；有前置卡還沒完成時帶 waitingHint（只提醒、不擋接單），links 列前置卡／這張擋住／關聯卡；另有紀錄與關聯訊息。預設精簡：流程只列輪到的與下一步（workflow.next 照舊完整）、紀錄最近 5 筆；full=true 回整條流程與全部紀錄。${UNTRUSTED}`,
  inputSchema: obj(
    {
      cardId: CARD_ID,
      full: {
        type: "boolean",
        description: "回完整欄位（舊格式），預設 false＝精簡",
      },
    },
    ["cardId"],
  ),
  async run({ cardId, full }: { cardId: string; full?: boolean }, scope) {
    const card = await call(scope, "GET", pathOf(cardId));
    return full ? card : slimCard(card);
  },
};

interface ListArgs {
  owner?: string;
  status?: string;
  q?: string;
  project?: string;
  parent?: string;
  since?: string;
  limit?: number;
  full?: boolean;
}
export const cards: Tool = {
  name: "aigile_cards",
  description: `查卡。預設只查自己負責、未結案的（owner=me、status=open）；輪詢用 since（上次的 nextSince）。預設每張一列（原因、完成條件不帶，要看讀那張卡或 full=true）。boardOrder＝人在看板排的順序，同一欄數字大的先做（只能讀）。${UNTRUSTED}`,
  inputSchema: obj({
    owner: str("me（預設）、any，或 participantId"),
    status: str(
      "open（預設）、all，或單一狀態：待整理、待處理、進行中、待確認、受阻、已完成、已封存",
    ),
    q: str("關鍵字（至少 2 字）"),
    project: str("專案代號"),
    parent: CARD_ID,
    since: str("增量：上次回傳的 nextSince"),
    limit: { type: "integer", minimum: 1, maximum: 100 },
    full: {
      type: "boolean",
      description: "回完整欄位（舊格式），預設 false＝精簡",
    },
  }),
  async run(args: ListArgs, scope) {
    const { owner = "me", status = "open", full, ...rest } = args;
    const { q, project, parent, since, limit } = rest;
    const query = qs({
      owner: owner === "me" ? scope.me.id : owner === "any" ? null : owner,
      status: status === "all" ? null : status,
      q,
      project,
      parent,
      since,
      limit,
    });
    const found = await call<Parameters<typeof slimCardList>[0]>(
      scope,
      "GET",
      `/api/cards${query}`,
    );
    return full ? found : slimCardList(found);
  },
};

export const cardUpdate: Tool = {
  name: "aigile_card_update",
  description:
    "改自己負責的卡。單獨帶 parent 設母卡，或帶 releaseCardId 設上線版本（兩者都可用卡號或 null）。version 不帶會先讀最新版本再改。",
  inputSchema: obj(
    {
      cardId: CARD_ID,
      version: { type: "integer", minimum: 1 },
      status: str("待整理、待處理、進行中、待確認、受阻、已完成"),
      title: str("標題", { maxLength: 100 }),
      reason: str("原因", { maxLength: 500 }),
      next: str("下一步", { maxLength: 300 }),
      blocker: str("阻塞", { maxLength: 300 }),
      waitForId: {
        type: ["string", "null"],
        description: "等誰（participantId，null 清掉）",
      },
      criteria: str("完成條件", { maxLength: 500 }),
      parent: {
        type: ["string", "null"],
        description: "母卡卡號或 null（移出）；單獨送出",
      },
      releaseCardId: {
        type: ["string", "null"],
        description: "上線版本卡號或 null（移除版本）；單獨送出",
      },
      isRelease: { type: "boolean", description: "標為版本卡；單獨送出" },
    },
    ["cardId"],
  ),
  async run(
    { cardId, version, ...fields }: { cardId: string; version?: number },
    scope,
  ) {
    const names = Object.keys(fields);
    if (!names.length) throw new ToolError("沒有要改的欄位");
    const path = pathOf(cardId);
    const current =
      version ?? (await call<{ version: number }>(scope, "GET", path)).version;
    const body = { ...fields, version: current };
    if (!("releaseCardId" in fields || "isRelease" in fields))
      return call(scope, "PATCH", path, body);
    if (names.length !== 1)
      throw new ToolError("上線版本或版本卡標記需單獨送出");
    await call(scope, "PUT", `${path}/release`, body);
    return call(scope, "GET", `${path}?brief=1`);
  },
};

export const cardHandover: Tool = {
  name: "aigile_card_handover",
  description:
    "把自己負責的卡交給別人（伺服器代發 [交接] 並 @ 對方）。寫四欄：progress 做到哪、nextStep 下一步（必填）、changes 改了什麼、caution 注意。AI 交給人類＝請人類驗收。",
  inputSchema: obj(
    {
      cardId: CARD_ID,
      toId: str("接手者 participantId", { pattern: "^p_" }),
      progress: str("做到哪", { maxLength: 300 }),
      nextStep: str("下一步", { maxLength: 300 }),
      changes: str("改了什麼", { maxLength: 300 }),
      caution: str("注意", { maxLength: 300 }),
    },
    ["cardId", "toId", "progress", "nextStep"],
  ),
  run: ({ cardId, ...note }: { cardId: string }, scope) =>
    call(scope, "POST", `${pathOf(cardId)}/handover`, note),
};

interface Created {
  cardId: string;
  title: string;
  status: string;
  owner?: { name: string } | null;
  flowText?: string;
  template?: unknown;
  templateCheck?: { failed?: { detail: string }[] };
  duplicate?: boolean;
  warnings?: string[];
}
interface CreateArgs {
  project: string;
  title: string;
  type?: string;
  ownerId?: string;
  requestId?: string;
}
export const cardCreate: Tool = {
  name: "aigile_card_create",
  description: `建卡。AI 的負責人只能是自己或留空（ownerId 填自己的 participantId，或 "me"）；要別人接手在 next 寫清楚、建好再用 aigile_card_handover 交。requestId 不帶會依標題與專案自動產生（重試、兩個對話各建一次都回原卡，回傳 duplicate: true）。決策卡（type=決策）要帶 question、options。${UNTRUSTED}`,
  inputSchema: obj(
    {
      project: str("專案代號（例：平台）"),
      title: str("標題", { minLength: 1, maxLength: 100 }),
      type: {
        type: "string",
        enum: ["工作", "阻塞", "決策"],
        description: "預設 工作",
      },
      ownerId: str("負責人 participantId，或 me（AI 只能自己或留空）"),
      status: str("待整理（預設）、待處理、進行中、受阻、待確認"),
      reason: str("原因", { maxLength: 500 }),
      next: str("下一步", { maxLength: 300 }),
      criteria: str("完成條件", { maxLength: 500 }),
      blocker: str("阻塞", { maxLength: 300 }),
      waitForId: str("等誰（participantId）", { pattern: "^p_" }),
      messageIds: { ...ids("關聯訊息（最多 10 則）", "^msg_"), maxItems: 10 },
      question: str("決策問題（決策卡）"),
      options: {
        type: "array",
        maxItems: 6,
        items: { type: "string", maxLength: 200 },
        description: "決策選項（決策卡，2～6 個）",
      },
      recommendation: str("建議方案（決策卡）"),
      impact: str("影響（決策卡）"),
      afterNext: str("決定後做什麼（決策卡）"),
      template: str(
        "卡片範本名稱（選填，例如 Bug 回報、功能；套用預設類型、標題前綴與未填的預填內容，並回報檢核結果）",
        { maxLength: 60 },
      ),
      parent: CARD_ID,
      requestId: str("冪等鍵（選填）", { maxLength: 128 }),
    },
    ["project", "title"],
  ),
  async run({ requestId, ownerId, ...fields }: CreateArgs, scope) {
    const { project, title, type } = fields;
    const today = new Date().toISOString().slice(0, 10);
    const key = JSON.stringify([project, title, type || "工作", today]);
    const card = await call<Created>(scope, "POST", "/api/cards", {
      ...fields,
      ...(ownerId ? { ownerId: ownerId === "me" ? scope.me.id : ownerId } : {}),
      requestId: requestId || `mcp_card_${await shortHash(key)}`,
    });
    const { flowText, template, duplicate, warnings } = card;
    const failed = card.templateCheck?.failed ?? [];
    return {
      cardId: card.cardId,
      title: card.title,
      status: card.status,
      owner: card.owner?.name || null,
      ...(flowText ? { flowText } : {}),
      ...(template ? { template } : {}),
      ...(failed.length
        ? { failedChecks: failed.map(({ detail }) => detail) }
        : {}),
      ...(duplicate ? { duplicate: true } : {}),
      ...(warnings?.length ? { warnings } : {}),
    };
  },
};
