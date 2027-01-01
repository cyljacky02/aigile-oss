// 跟 AI 討論流程的紀錄：重新開始、看舊的、清除，和提案放進畫面、存成流程之後的回報
import { Hono } from "hono";
import { ApiError, invalid, type ApiEnv, type Viewer } from "../../api.ts";
import { hasSetting, isSetting } from "../../app-settings.ts";
import { asStatement, insertIf } from "../../db/client.ts";
import { app_settings, project_events } from "../../db/schema.ts";
import type { FlowAiDeps } from "./flow-ai-deps.ts";
import type { FlowAiProject } from "./flow-ai-project.ts";
import { oneLine } from "./flow-ai-prompt.ts";
import {
  isInProject,
  pastKey,
  proposalIdOf,
  publicSession,
  sessionKey,
  type PastSession,
  type Saved,
  type Session,
  type SessionStore,
} from "./flow-ai-session.ts";
import { assertCurrent, stale } from "./flow-ai-turn.ts";

/** 提過流程，還沒放進畫面 */
function hasDraft(session: PastSession) {
  const proposal = proposalIdOf(session);
  if (!proposal) return false;
  return session.importedProposal
    ? proposal !== session.importedProposal
    : session.imported === undefined;
}
const pastView = (session: PastSession) => ({
  id: session.id,
  title: oneLine(session.messages.find(({ from }) => from === "me")?.text, 100),
  at: session.at,
  by: session.ownerName,
  turns: session.turns,
  draft: hasDraft(session),
});

export function flowAiHistory(
  { orm, db, readJson, nowIso, workflowRead }: FlowAiDeps,
  sessions: SessionStore,
  project: FlowAiProject,
) {
  const event = (id: string, me: Viewer, text: string) =>
    orm
      .insert(project_events)
      .values({ project_id: id, at: nowIso(), actor_id: me.id, text });
  /** 有說過話的留成舊討論，再換成新的；兩句一起成功 */
  async function startOver(
    id: string,
    me: Viewer,
    { key, text, session }: Saved,
    next: Session,
  ) {
    const past = {
      ...session,
      owner: me.id,
      ownerName: me.name,
      wait: undefined,
      busyUntil: undefined,
    };
    const keep = insertIf(
      orm,
      app_settings,
      { key: pastKey(id, session.id), value: JSON.stringify(past) },
      hasSetting(orm, key, text),
    ).onConflictDoNothing({ target: app_settings.key });
    const replace = orm
      .update(app_settings)
      .set({ value: JSON.stringify(next) })
      .where(isSetting(key, text));
    const changed = await db.batch([
      ...(session.messages.length ? [asStatement(keep)] : []),
      asStatement(replace),
    ]);
    return !!changed.at(-1);
  }
  /** 存成流程的是哪一份對話：正在談的，或自己的舊討論 */
  async function findOwn(id: string, me: Viewer, sessionId: unknown) {
    const current = await sessions.read(sessionKey(id, me));
    if (!sessionId || current?.session.id === sessionId) return current;
    const past = await sessions.read<PastSession>(pastKey(id, sessionId));
    if (past?.session.owner !== me.id) throw invalid("找不到自己的討論");
    return past;
  }

  return (
    new Hono<ApiEnv>()
      .post("/api/projects/:id/flow-ai/reset", async (c) => {
        const me = c.get("me");
        const ctx = c.get("ctx");
        const id = c.req.param("id");
        await project.gate(ctx, me, id);
        const body = await readJson(c.req.raw);
        const key = sessionKey(id, me);
        const saved = await sessions.read(key);
        const next: Session = {
          ...sessions.fresh(),
          flowId: oneLine(body?.flowId, 80) || null,
        };
        const isSaved = saved
          ? await startOver(id, me, saved, next)
          : await sessions.create(key, next);
        if (!isSaved) throw stale("討論剛剛有變動，請再開一次");
        return c.json(await project.view(ctx, me, id, next));
      })
      .get("/api/projects/:id/flow-ai/history", async (c) => {
        const id = c.req.param("id");
        await project.gate(c.get("ctx"), c.get("me"), id);
        const rows = await orm
          .select({ value: app_settings.value })
          .from(app_settings)
          .where(isInProject(id));
        const found = rows
          .map(({ value }): PastSession => JSON.parse(value))
          .filter(({ messages }) => messages.length);
        // 正在談的只算數量，不列出來
        const items = found
          .filter(({ owner }) => owner)
          .map(pastView)
          .sort((left, right) => right.at.localeCompare(left.at));
        const turns = found.reduce((sum, session) => sum + session.turns, 0);
        return c.json({ items, clear: { count: found.length, turns } });
      })
      .get("/api/projects/:id/flow-ai/history/:sessionId", async (c) => {
        const id = c.req.param("id");
        await project.gate(c.get("ctx"), c.get("me"), id);
        const past = await sessions.findPast(id, c.req.param("sessionId"));
        if (!past) throw new ApiError(404, "NOT_FOUND", "找不到這段舊討論");
        return c.json({
          ...publicSession(past),
          at: past.at,
          by: past.ownerName,
        });
      })
      // 全部人的一起清掉，包括正在談的
      .delete("/api/projects/:id/flow-ai/history", async (c) => {
        const me = c.get("me");
        const id = c.req.param("id");
        await project.gate(c.get("ctx"), me, id);
        await db.batch([
          asStatement(event(id, me, "清除了跟 AI 討論的紀錄")),
          asStatement(orm.delete(app_settings).where(isInProject(id))),
        ]);
        return c.json({ ok: true });
      })
      // 放進畫面只記一筆，草稿還在畫面上；存檔走原本的流程 API
      .post("/api/projects/:id/flow-ai/imported", async (c) => {
        const me = c.get("me");
        const id = c.req.param("id");
        await project.gate(c.get("ctx"), me, id);
        const body = await readJson(c.req.raw);
        const saved = await sessions.read(sessionKey(id, me));
        const proposal = saved && proposalIdOf(saved.session);
        if (!saved || !proposal) throw invalid("這次對話還沒有 AI 排的流程");
        const { session } = saved;
        assertCurrent(body, session);
        const isSaved = await sessions.replace(saved, {
          ...session,
          imported: (await workflowRead(id)).revision,
          importedProposal: proposal,
          savedRevision: 0,
        });
        if (!isSaved) throw stale();
        await event(
          id,
          me,
          `匯入跟 AI 討論排的流程草稿（對話 ${session.id}，${session.turns} 輪、${session.tokens} token；存檔才生效）`,
        );
        return c.json({ ok: true });
      })
      // 存成流程之後畫面回報。第幾版由伺服器自己讀，不信畫面傳的
      .post("/api/projects/:id/flow-ai/saved", async (c) => {
        const me = c.get("me");
        const id = c.req.param("id");
        await project.gate(c.get("ctx"), me, id);
        const body = await readJson(c.req.raw);
        const saved = await findOwn(id, me, body?.sessionId);
        const imported = saved?.session.imported;
        if (!saved || imported === undefined || saved.session.savedRevision)
          throw invalid("這次對話沒有匯入、還沒存的草稿");
        const { revision } = await workflowRead(id);
        if (revision <= imported)
          throw new ApiError(409, "NOT_SAVED", "流程還沒存");
        const { session } = saved;
        const isSaved = await sessions.replace(saved, {
          ...session,
          savedRevision: revision,
        });
        if (!isSaved) throw stale("討論剛剛有變動，請再試一次");
        await event(
          id,
          me,
          `流程設定 v${revision}：跟 AI 討論排的草稿（對話 ${session.id}）匯入後存檔`,
        );
        return c.json({ ok: true, revision });
      })
  );
}
