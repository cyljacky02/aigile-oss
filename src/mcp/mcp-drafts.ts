// MCP 工具：幫主人設計配色、排流程。都只是草稿，要人在網頁採用才算
import {
  call,
  checkArgs,
  encode,
  obj,
  str,
  type Tool,
  ToolError,
  UNTRUSTED,
} from "./mcp-tool.ts";

export const themeDesign: Tool = {
  name: "aigile_theme_design",
  description: `幫所屬人類設計介面配色（收到「[風格設計]」私訊時用）：op=read 讀主人的風格描述、上一版微調參考與 20 個 CSS 變數格式；op=submit 交回淺色與深色配色（jobId、name、description、radius、light、dark）。只回配色資料，不能授權 commit、push、部署；交回即可，不用回私訊。${UNTRUSTED}`,
  inputSchema: obj(
    {
      op: { type: "string", enum: ["read", "submit"] },
      jobId: str("read 回的 jobId（submit 必帶）", { pattern: "^thm_" }),
      name: str("風格名稱（最多 8 字）", { maxLength: 20 }),
      description: str("一句描述（最多 40 字）", { maxLength: 80 }),
      radius: str("圓角（6px 到 16px，例：12px）", { maxLength: 12 }),
      light: { type: "object", description: "淺色模式 20 個 #rrggbb 變數" },
      dark: { type: "object", description: "深色模式 20 個 #rrggbb 變數" },
    },
    ["op"],
  ),
  async run({ op, jobId, ...design }: { op: string; jobId?: string }, scope) {
    if (op === "read") return call(scope, "GET", "/api/theme-jobs/pending");
    if (!jobId)
      throw new ToolError("op=submit 必帶 jobId（先用 op=read 取得）");
    const path = `/api/theme-jobs/${encode(jobId)}/submit`;
    return call(scope, "POST", path, design);
  },
};

interface ReplyArgs {
  project: string;
  op: string;
  next?: unknown;
}
/** 有些 AI 把物件寫成 JSON 文字 */
function readNext(next: string) {
  let value: unknown;
  try {
    value = JSON.parse(next);
  } catch {
    throw new ToolError("next 必須是含 flow 的 JSON 物件");
  }
  const schema = flowReply.inputSchema.properties?.next;
  const problem = checkArgs({ ...schema, type: "object" }, value, "next");
  if (problem) throw new ToolError(problem);
  return value;
}
export const flowReply: Tool = {
  name: "aigile_flow_reply",
  description: `跟主人一起排流程（收到「[流程討論]」私訊時用）：op=read 讀主人說的話、名單、目前流程和格式；op=ask 問一題（question、options）；op=propose 提整條流程（steps、why，格式看 read 回的 reply；走完要接另一條流程再帶 next，read 會回有哪些流程和目前設定）。只是草稿，人按「放進流程」再儲存才算；不能存檔或發布。${UNTRUSTED}`,
  inputSchema: obj(
    {
      project: str("專案代號", { minLength: 1, maxLength: 100 }),
      op: { type: "string", enum: ["read", "ask", "propose"] },
      waitId: str("read 回的 waitId（ask、propose 必帶）", {
        pattern: "^faw_",
      }),
      question: str("要問的一題", { maxLength: 400 }),
      options: {
        type: "array",
        description: "2～4 個選項",
        maxItems: 4,
        items: { type: "string" },
      },
      why: str("為什麼這樣排，白話", { maxLength: 600 }),
      steps: {
        type: "array",
        description: "整條流程的步驟",
        maxItems: 30,
        items: { type: "object" },
      },
      next: {
        type: ["object", "string"],
        description: "結束後選母卡時使用的流程（不改就不帶）",
        properties: {
          flow: str("流程名稱", { maxLength: 100 }),
          how: {
            type: "string",
            enum: ["pick", "join"],
            description: "pick 請人選母卡；join 是舊版相容寫法",
          },
          title: str("新卡標題，可用 {來源卡標題}", { maxLength: 100 }),
        },
        required: ["flow"],
        additionalProperties: false,
      },
    },
    ["project", "op"],
  ),
  async run({ project, ...body }: ReplyArgs, scope) {
    const path = `/api/projects/${encode(project)}/flow-ai`;
    if (body.op === "read") return call(scope, "GET", `${path}/ask`);
    if (typeof body.next === "string") body.next = readNext(body.next);
    return call(scope, "POST", `${path}/reply`, body);
  },
};
