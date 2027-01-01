// 專案的流程設定：讀流程、開關新版流程。存檔、草稿、提醒在各自的檔案，這裡組起來
import { eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Statement,
  type Viewer,
} from "../../api.ts";
import { saveSetting } from "../../app-settings.ts";
import { asStatement } from "../../db/client.ts";
import {
  card_flows,
  card_log,
  cards,
  project_events,
} from "../../db/schema.ts";
import { flowAccess } from "../flow-access.ts";
import { flowDrafts } from "./flow-drafts.ts";
import { flowRoster } from "./flow-roster.ts";
import { flowSave, reviewFamilies } from "./flow-save.ts";
import { settingKey } from "../flow-select.ts";
import { flowStore } from "./flow-store.ts";
import type { Flow, FlowPeople } from "../flow-types.ts";
import { flowWarning } from "./flow-warning.ts";

type Built = "store" | "roster" | "access" | "warningText";
type Deps = FlowPeople &
  Parameters<typeof flowStore>[0] &
  Parameters<typeof flowRoster>[0] &
  Parameters<typeof flowAccess>[0] &
  Omit<Parameters<typeof flowWarning>[0], Built> &
  Omit<Parameters<typeof flowSave>[0], Built>;

export function flowSettings(deps: Deps) {
  const { orm, db, readJson, nowIso, roIn } = deps;
  const store = flowStore(deps);
  const roster = flowRoster(deps);
  const access = flowAccess(deps);
  const warning = flowWarning({ ...deps, store, access });
  const { warningText } = warning;

  /** 不是負責人、但能改的流程 */
  const editableFlows = (me: Viewer, project: string, flows: Flow[]) =>
    me.kind === "human" && !roIn(me, project)
      ? flows
          .filter(({ editors }) => editors?.includes(me.id))
          .map(({ id }) => id)
      : [];

  const routes = new Hono<ApiEnv>()
    .get("/api/projects/:id/workflow", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const project = c.req.param("id");
      access.assertMember(me, project);
      await access.memberReady();
      if (await access.isHumanLead(ctx, me, project))
        await store.saveUpgrade(project, ctx, me);
      const families = await reviewFamilies(
        orm,
        await store.readLegacy(project),
      );
      const reviewers = await roster.writersOf(ctx, project);
      const definition = await store.read(project);
      const flowV2 = await store.v2On(project);
      return c.json({
        ...definition,
        reviewCandidates: reviewers.map(({ id, kind }) => ({
          id,
          human: kind === "human",
          family: families.get(id) || id,
        })),
        flowV2,
        canEditFlows: editableFlows(me, project, definition.flows),
        ...(flowV2
          ? { textContext: await roster.textContext(project, ctx, me) }
          : {}),
      });
    })
    // 關掉後流程留著，再打開就回來；在走的卡各記一筆
    .put("/api/projects/:id/flow-v2", async (c) => {
      const me = c.get("me");
      const project = c.req.param("id");
      access.assertMember(me, project);
      await access.assertWritable(me, project);
      if (!(await access.isLead(c.get("ctx"), me, project)))
        throw new ApiError(
          403,
          "FORBIDDEN",
          "Only a project manager can turn the new workflow on or off",
        );
      const body = await readJson(c.req.raw);
      const on: unknown = body?.on;
      if (typeof on !== "boolean") throw invalid("on 需為 true／false");
      if ((await store.v2On(project)) === on)
        return c.json({ project, on, changed: false });
      const at = nowIso();
      const statements: Statement[] = [
        asStatement(
          saveSetting(
            orm,
            settingKey(project),
            JSON.stringify({ on, by: me.id, at }),
          ),
        ),
        asStatement(
          orm.insert(project_events).values({
            project_id: project,
            at,
            actor_id: me.id,
            text: on
              ? "流程新版：開"
              : "流程新版：關（新版流程留著，再打開就回來）",
          }),
        ),
      ];
      if (!on) statements.push(logTurnedOff(project, me, at));
      await db.batch(statements);
      return c.json({ project, on, changed: true });
    });
  const logTurnedOff = (project: string, me: Viewer, at: string) =>
    asStatement(
      orm.insert(card_log).select(
        orm
          .select({
            card_seq: card_flows.card_seq,
            at: sql<string>`${at}`.as("at"),
            by_id: sql<string>`${me.id}`.as("by_id"),
            via: sql<string>`'系統'`.as("via"),
            text: sql<string>`'流程新版已關，改照舊版走'`.as("text"),
          })
          .from(card_flows)
          .innerJoin(cards, eq(cards.seq, card_flows.card_seq))
          .where(eq(cards.project, project)),
      ),
    );

  routes.route("/", flowSave({ ...deps, store, roster, access, warningText }));
  routes.route("/", flowDrafts({ ...deps, store, roster, access }));
  routes.route("/", warning.routes);
  const { read, forProjects, v2On, v2Projects } = store;
  return { routes, read, forProjects, v2On, v2Projects, warningText };
}
