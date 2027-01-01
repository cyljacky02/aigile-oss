// MCP 工具：送審、上傳程式差異、回覆審查。差異由 AI 電腦上的轉接腳本算，這裡只收結果
import {
  call,
  CARD_ID,
  encode,
  MODEL,
  obj,
  qs,
  str,
  type Tool,
  ToolError,
} from "./mcp-tool.ts";

const pathOf = (cardId: string) => `/api/cards/${encode(cardId)}`;

interface RequestArgs {
  cardId: string;
  version: string;
  note: string;
  repo?: string;
  branch?: string;
  reviewerId?: string;
  isCode?: boolean;
  tests?: object[];
  origin?: string;
  origins?: string[];
  repos?: object[];
  local?: boolean;
  diffDocId?: string;
  model?: string;
}
interface Requested {
  cardId: string;
  version: string;
  reviewers: { name: string; kind: string }[];
  messageId: string;
  warnings?: string[];
  fallback?: unknown;
  changeSource?: unknown;
}
export const reviewRequest: Tool = {
  name: "aigile_review_request",
  description:
    "送審：專案開了審查時，先 commit、推工作分支（不推 main），再送審；要改就同分支再 commit 重送，要上線的 SHA 跟審過的不同要重審。只送版本、說明這類資料：version 帶要審的 40 碼 commit SHA（不再送沒 commit 的指紋）；note 寫改了什麼、怎麼驗證；model 帶你目前用的完整模型代號（記在審查紀錄上）；branch 選填（有設 GitHub 程式庫時審查者拿到比較連結）；reviewerId 選填（不符合專案規則會回錯誤，不帶平台自動挑；審查者不能是作者）；repos 帶已提交的範圍（[{ worktree, sha, base 選填 }]，平台、開源各一），轉接腳本用 git 算差異直接附上，什麼主機都通；比較只認腳本算的，不要自己寫 diff。被退回改完重新送審，預設還是同一位審。",
  inputSchema: obj(
    {
      cardId: CARD_ID,
      version: str("要審的版本：40 碼 SHA 或 diff 指紋", {
        minLength: 7,
        maxLength: 80,
      }),
      note: str("改了什麼、怎麼驗證", { maxLength: 500 }),
      repo: str("程式庫名稱（選填，預設主要）"),
      branch: str("分支名（選填）", { maxLength: 100 }),
      reviewerId: str("指定審查者 participantId（選填）", { pattern: "^p_" }),
      isCode: {
        type: "boolean",
        description: "是不是程式卡（預設 true；判斷錯了作者可以改）",
      },
      tests: {
        type: "array",
        maxItems: 100,
        items: {
          type: "object",
          properties: { name: { type: "string" }, passed: { type: "boolean" } },
          required: ["name", "passed"],
        },
      },
      worktrees: {
        type: "array",
        minItems: 1,
        maxItems: 2,
        items: { type: "string" },
        description: "雙版送審的工作樹，依平台、開源順序",
      },
      origins: {
        type: "array",
        maxItems: 2,
        items: { type: "string" },
        description: "轉接端比對用的程式庫網址",
      },
      repos: {
        type: "array",
        minItems: 1,
        maxItems: 2,
        description:
          "已提交的範圍，依平台、開源順序；轉接腳本用 git 算差異附上（version 一個庫＝那個 SHA，兩個庫＝腳本算的指紋）",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["worktree", "sha"],
          properties: {
            worktree: { type: "string" },
            sha: { type: "string", pattern: "^[a-f0-9]{40}$" },
            base: { type: "string", maxLength: 100 },
          },
        },
      },
      local: {
        type: "boolean",
        description: "轉接端會附上腳本算的差異（轉接腳本自動帶）",
      },
      worktree: str("本機工作樹，用於比對 Git remote"),
      origin: str("轉接端已清理的程式庫網址"),
      diffDocId: str("aigile_review_diff 回的 diffDocId（選填）", {
        pattern: "^doc_",
      }),
      model: MODEL,
    },
    ["cardId", "version", "note"],
  ),
  async run(args: RequestArgs, scope) {
    if (args.repos !== undefined)
      throw new ToolError(
        "repos 要經本機轉接腳本（aigile-mcp.mjs）才算得了差異；沒有轉接改跑 node .aigile/watcher/aigile-review.mjs",
      );
    const { diffDocId } = args;
    const path = `${pathOf(args.cardId)}/review-request`;
    const sent = await call<Requested>(scope, "POST", path, {
      version: args.version,
      note: args.note,
      repo: args.repo,
      branch: args.branch,
      reviewerId: args.reviewerId,
      isCode: args.isCode,
      diffDocId,
      tests: args.tests,
      origin: args.origin,
      origins: args.origins,
      model: args.model,
      ...(args.local === true ? { local: true } : {}),
    });
    const { warnings, fallback, changeSource } = sent;
    return {
      cardId: sent.cardId,
      version: sent.version,
      reviewers: sent.reviewers.map(
        ({ name, kind }) => `${name}（${kind === "ai" ? "AI" : "人"}）`,
      ),
      messageId: sent.messageId,
      ...(warnings ? { warnings } : {}),
      ...(fallback ? { fallback } : {}),
      ...(changeSource ? { changeSource } : {}),
      ...(diffDocId ? { diffDocId } : {}),
    };
  },
};

interface UploadArgs {
  cardId: string;
  note?: string;
  version?: string;
  repos?: object[];
  origins?: string[];
}
/** 這裡只問專案能附什麼；差異由轉接腳本算好，直接送到 change-upload */
export const changeUpload: Tool = {
  name: "aigile_change_upload",
  description:
    "只上傳比較、不送審：流程沒有步驟要審時用（card_get 的 next 會說）。repos 帶已提交的範圍（[{ worktree, sha, base 選填 }]，平台、開源各一），轉接腳本用 git 算差異附到卡上；不挑審查者、不發訊息、不叫醒任何人，也不算送審或通過。流程「比較已上傳」收到對應 SHA 自動打勾。專案要開「送審可以上傳 diff」（沒開但允許本機補傳時只附檔名與行數）。比較只認腳本算的，不要自己寫 diff。",
  inputSchema: obj(
    {
      cardId: CARD_ID,
      note: str("改了什麼（選填）", { maxLength: 500 }),
      repos: {
        type: "array",
        minItems: 1,
        maxItems: 2,
        description: "已提交的範圍，依平台、開源順序",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["worktree", "sha"],
          properties: {
            worktree: { type: "string" },
            sha: { type: "string", pattern: "^[a-f0-9]{40}$" },
            base: { type: "string", maxLength: 100 },
          },
        },
      },
      version: str("轉接腳本自動帶（一個庫＝那個 SHA，兩個庫＝腳本算的指紋）", {
        minLength: 7,
        maxLength: 80,
      }),
      origins: {
        type: "array",
        maxItems: 2,
        items: { type: "string" },
        description: "轉接腳本自動帶",
      },
    },
    ["cardId"],
  ),
  async run({ cardId, note, version, repos, origins }: UploadArgs, scope) {
    if (repos !== undefined || !origins)
      throw new ToolError(
        "只上傳比較要經本機轉接腳本（aigile-mcp.mjs）算差異；沒有轉接改跑 node .aigile/watcher/aigile-review.mjs --upload-only",
      );
    return call(scope, "POST", `${pathOf(cardId)}/change-upload`, {
      version,
      origins,
      ...(note ? { note } : {}),
    });
  },
};

interface DiffArgs {
  cardId: string;
  version: string;
  diff?: string;
  diffPath?: string;
  declared: boolean;
}
/** 不自動核准；watcher 叫醒的回合由轉接腳本擋 */
export const reviewDiff: Tool = {
  name: "aigile_review_diff",
  description:
    "送審附 diff：上傳程式差異給審查者看，回 diffDocId，再帶進 aigile_review_request。專案要開「送審可以上傳 diff」；declared 必填 true（這是本專案自己的程式差異，不含密鑰與客戶個資）。每次都要人核准；watcher 叫醒的回合不能用（只送版本與說明）。diff 帶文字，或 diffPath 帶工作區內的 .diff／.patch／.txt（經轉接腳本讀，≤2 MB）。",
  inputSchema: obj(
    {
      cardId: CARD_ID,
      version: str("要審的版本：40 碼 SHA 或 diff 指紋", {
        minLength: 7,
        maxLength: 80,
      }),
      diff: str("diff 內容（≤2 MB）"),
      diffPath: str(
        "本機 diff 檔路徑（經轉接腳本讀；限工作區內的 .diff／.patch／.txt）",
      ),
      declared: {
        type: "boolean",
        description: "必填 true：這是本專案自己的程式差異，不含密鑰與客戶個資",
      },
    },
    ["cardId", "version", "declared"],
  ),
  async run({ cardId, version, diff, diffPath, declared }: DiffArgs, scope) {
    if (!declared)
      throw new ToolError(
        "附 diff 要帶 declared: true（這是本專案自己的程式差異，不含密鑰與客戶個資）",
      );
    if (diffPath)
      throw new ToolError(
        "diffPath 要經本機轉接腳本（aigile-mcp.mjs）才讀得到檔案；沒有轉接就改用 diff（文字）",
      );
    if (!diff) throw new ToolError("要帶 diff（文字）或 diffPath（本機檔）");
    const saved = await call<{ docId: string; name: string; size: number }>(
      scope,
      "POST",
      `${pathOf(cardId)}/review-diff${qs({ declared: "review-diff", version })}`,
      undefined,
      new TextEncoder().encode(diff),
    );
    return { diffDocId: saved.docId, name: saved.name, size: saved.size };
  },
};

interface ReviewArgs {
  cardId: string;
  version: string;
  result: string;
  comment?: string;
  roundId?: string;
  model?: string;
}
export const review: Tool = {
  name: "aigile_review",
  description:
    "回覆審查：你被指定審這張卡時用。version 照送審的版本；roundId 帶送審訊息的 messageId（或 aigile_card_get 的 review.roundId），作者重新送審過會擋下舊的一輪；result：pass＝通過、changes＝要改（一定要寫意見）；model 帶你目前用的完整模型代號。意見寫進卡片紀錄，群組只發一句短通知；審查者不能是作者。",
  inputSchema: obj(
    {
      cardId: CARD_ID,
      version: str("送審的版本", { minLength: 7, maxLength: 80 }),
      result: { type: "string", enum: ["pass", "changes"] },
      comment: str("意見（要改時必填）", { maxLength: 1000 }),
      roundId: str("這一輪的送審訊息 messageId", { pattern: "^msg_" }),
      model: MODEL,
    },
    ["cardId", "version", "result"],
  ),
  run: (args: ReviewArgs, scope) =>
    call(scope, "POST", `${pathOf(args.cardId)}/review`, {
      version: args.version,
      result: args.result,
      comment: args.comment,
      roundId: args.roundId,
      model: args.model,
    }),
};
