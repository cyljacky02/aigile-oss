// AI 工具：管理員關掉用不了的（全站一份）、啟動時走 MCP 還是 REST。
// 只擋新接入：接入文字、一次性連結、一行啟動；已經接好的 AI 照常
import { Hono } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Person,
  type ReadJson,
  type RequestScope,
} from "./api.ts";
import { toolKeys, toolLabel } from "./agent-tools.js";

/** 沒說用哪個工具，就照 Claude Code */
const DEFAULT_TOOL = "claude";
const TOOLS: string[] = toolKeys();
export const toolOf = (value: unknown) =>
  TOOLS.find((key) => key === value) ?? null;

interface Deps {
  readJson: ReadJson;
  getJson(key: string): Promise<unknown>;
  setJson(key: string, value: unknown): Promise<unknown>;
  requireAdmin(ctx: RequestScope, me: Person, what: string): Promise<void>;
  requireHuman(me: Person): void;
  /** 記進群組異動紀錄 */
  record(me: Person, text: string): Promise<void>;
}

export function aiToolSettings({
  readJson,
  getJson,
  setJson,
  requireAdmin,
  requireHuman,
  record,
}: Deps) {
  /** 關掉的工具。全關就當沒關，不讓人完全接不了 */
  async function readOff() {
    const saved = (await getJson("ai_tools")) as { off?: unknown } | null;
    const listed = Array.isArray(saved?.off) ? new Set(saved.off) : new Set();
    const off = [...listed].filter((key) => toolOf(key)) as string[];
    return off.length >= TOOLS.length ? [] : off;
  }
  const readTransport = async () =>
    (await getJson("launch_transport")) === "rest" ? "rest" : "mcp";
  /** 工具被關掉時是它的名稱；沒關是 null */
  async function closedTool(tool: unknown): Promise<string | null> {
    const key = toolOf(tool) ?? DEFAULT_TOOL;
    return (await readOff()).includes(key) ? toolLabel(key) : null;
  }
  async function assertToolOn(tool: unknown) {
    const closed = await closedTool(tool);
    if (closed)
      throw new ApiError(
        403,
        "TOOL_DISABLED",
        `${closed} 已被管理員關閉，請改用其他工具接入。`,
      );
  }
  const view = async (off: string[]) => ({
    transport: await readTransport(),
    tools: TOOLS.map((key) => ({
      key,
      name: toolLabel(key),
      on: !off.includes(key),
    })),
    off,
  });
  const namesOf = (keys: string[]) => keys.map((k) => toolLabel(k)).join("、");

  const routes = new Hono<ApiEnv>()
    .get("/api/ai-tools", async (c) => {
      requireHuman(c.get("me"));
      return c.json(await view(await readOff()));
    })
    .put("/api/ai-tools", async (c) => {
      const me = c.get("me");
      await requireAdmin(c.get("ctx"), me, "設定 AI 工具開關");
      const { off: given } = await readJson(c.req.raw);
      if (!Array.isArray(given) || given.some((key) => typeof key !== "string"))
        throw invalid(`off 需為陣列，只能是 ${TOOLS.join("、")}`);
      if (given.some((key) => !toolOf(key)))
        throw invalid(`off 只能是 ${TOOLS.join("、")}`);
      const off = TOOLS.filter((key) => given.includes(key));
      if (off.length >= TOOLS.length)
        throw new ApiError(
          409,
          "LAST_TOOL",
          "至少要留一個工具開著，不然新的 AI 都接不進來。",
        );
      const before = await readOff();
      const closed = off.filter((key) => !before.includes(key));
      const opened = before.filter((key) => !off.includes(key));
      if (!closed.length && !opened.length) return c.json(await view(before));
      await setJson("ai_tools", { off });
      if (closed.length)
        await record(me, `${me.name} 關閉 AI 工具：${namesOf(closed)}`);
      if (opened.length)
        await record(me, `${me.name} 打開 AI 工具：${namesOf(opened)}`);
      return c.json(await view(off));
    })
    .put("/api/ai-tools/transport", async (c) => {
      await requireAdmin(c.get("ctx"), c.get("me"), "設定 AI 接入模式");
      const { transport } = await readJson(c.req.raw);
      if (transport !== "mcp" && transport !== "rest")
        throw invalid("transport 只接受 mcp 或 rest");
      await setJson("launch_transport", transport);
      return c.json({ transport });
    });
  return { routes, readOff, readTransport, closedTool, assertToolOn };
}
