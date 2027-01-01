// 提醒：流程做好了，卻沒有任何新卡會走。負責人可以關掉，之後多了新流程再提醒
import { and, desc, eq, inArray, ne, notInArray } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Db,
  type ReadJson,
} from "../../api.ts";
import { saveSetting } from "../../app-settings.ts";
import { asStatement, type Orm } from "../../db/client.ts";
import {
  app_settings,
  card_flows,
  cards,
  project_events,
} from "../../db/schema.ts";
import type { FlowAccess } from "../flow-access.ts";
import { FLOW_CARD_TYPES, newFlows, unusedFlows } from "../flow-select.ts";
import type { FlowStore } from "./flow-store.ts";

const PATH = "/api/projects/:id/flow-warning";
/** 列幾張沒走流程的新卡當例子 */
const EXAMPLES = 2;

interface Deps {
  orm: Orm;
  db: Db;
  readJson: ReadJson;
  nowIso(): string;
  getJson(key: string): Promise<unknown>;
  cardKey(card: typeof cards.$inferSelect): string | null;
  store: Pick<FlowStore, "read" | "v2On">;
  access: FlowAccess;
}

export function flowWarning({
  orm,
  db,
  readJson,
  nowIso,
  getJson,
  cardKey,
  store,
  access,
}: Deps) {
  const keyOf = (project: string) => `flownowarn:${project}`;
  async function read(project: string) {
    if (!(await store.v2On(project))) return null;
    const unused = unusedFlows(await store.read(project));
    if (!unused) return null;
    const off = (await getJson(keyOf(project))) as { flows: string[] } | null;
    const last = unused.flows[unused.flows.length - 1];
    return {
      flowId: last.id,
      flowName: last.name,
      types: unused.unset,
      dismissed:
        !!off && unused.flows.every(({ id }) => off.flows.includes(id)),
    };
  }
  /** 開卡、AI 改流程時附的一句；null 是不用提醒 */
  async function warningText(project: string) {
    const warning = await read(project);
    return warning && !warning.dismissed
      ? `「${warning.flowName}」目前不會套到任何卡（新卡不走流程）：要請管理員或專案負責人到流程設定套用`
      : null;
  }
  async function readExamples(project: string) {
    const inFlow = orm
      .select({ seq: card_flows.card_seq })
      .from(card_flows)
      .where(ne(card_flows.flow_id, ""));
    const rows = await orm
      .select()
      .from(cards)
      .where(
        and(
          eq(cards.project, project),
          inArray(cards.type, [...FLOW_CARD_TYPES]),
          notInArray(cards.status, ["已完成", "已封存"]),
          notInArray(cards.seq, inFlow),
        ),
      )
      .orderBy(desc(cards.seq))
      .limit(EXAMPLES);
    return rows.map(cardKey).reverse();
  }

  const routes = new Hono<ApiEnv>()
    .get(PATH, async (c) => {
      const me = c.get("me");
      const project = c.req.param("id");
      access.assertMember(me, project);
      await access.memberReady();
      const warning = await read(project);
      if (!warning) return c.json({ warning: null });
      const canApply = await access.isHumanLead(c.get("ctx"), me, project);
      const wantsExamples =
        new URL(c.req.url).searchParams.get("recent") === "1";
      return c.json({
        warning: {
          ...warning,
          canApply,
          ...(wantsExamples ? { recent: await readExamples(project) } : {}),
        },
      });
    })
    .put(PATH, async (c) => {
      const me = c.get("me");
      const project = c.req.param("id");
      access.assertMember(me, project);
      await access.assertWritable(me, project);
      if (!(await access.isHumanLead(c.get("ctx"), me, project)))
        throw new ApiError(
          403,
          "FORBIDDEN",
          "只有管理員或專案負責人能關掉或打開這個提醒",
        );
      const body = await readJson(c.req.raw);
      const off: unknown = body?.off;
      if (typeof off !== "boolean") throw invalid("off 需為 true／false");
      const key = keyOf(project);
      const flows = newFlows(await store.read(project)).map(({ id }) => id);
      await db.batch([
        asStatement(
          off
            ? saveSetting(
                orm,
                key,
                JSON.stringify({ flows, by: me.id, at: nowIso() }),
              )
            : orm.delete(app_settings).where(eq(app_settings.key, key)),
        ),
        asStatement(
          orm.insert(project_events).values({
            project_id: project,
            at: nowIso(),
            actor_id: me.id,
            text: off ? "流程提醒：新卡本來就不走流程" : "流程提醒：改回提醒",
          }),
        ),
      ]);
      return c.json({ project, off });
    });
  return { routes, warningText };
}
export type FlowWarning = ReturnType<typeof flowWarning>;
