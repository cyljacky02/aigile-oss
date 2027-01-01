// 流程草稿：內建範本、從別的專案複製、舊流程換成新格式。都不存，畫面看過再存
import { Hono } from "hono";
import { invalid, type ApiEnv, type ReadJson } from "../../api.ts";
import type { FlowAccess } from "../flow-access.ts";
import { copyToV2 } from "./flow-copy.ts";
import type { FlowRoster } from "./flow-roster.ts";
import { hasV2 } from "../flow-rules.ts";
import { newFlows } from "../flow-select.ts";
import type { FlowStore } from "./flow-store.ts";
import {
  buildSet,
  buildTemplate,
  copyFlows,
  FLOW_TEMPLATE_IDS,
  templateName,
} from "./flow-templates.ts";
import { toText } from "../text/flow-text-write.ts";
import type { FlowPeople } from "../flow-types.ts";

const PATH = "/api/projects/:id/workflow";

interface Deps extends Pick<FlowPeople, "peopleMap" | "roleNamesIn"> {
  readJson: ReadJson;
  store: Pick<FlowStore, "read">;
  roster: Pick<FlowRoster, "rolesOf" | "textContext">;
  access: FlowAccess;
}

export const flowDrafts = ({
  readJson,
  peopleMap,
  roleNamesIn,
  store,
  roster,
  access,
}: Deps) =>
  new Hono<ApiEnv>()
    .get(`${PATH}/templates`, async (c) => {
      const project = c.req.param("id");
      access.assertMember(c.get("me"), project);
      const roles = await roster.rolesOf(c.get("ctx"), project);
      return c.json({
        items: FLOW_TEMPLATE_IDS.map((id) => {
          const { flows, notes } = buildTemplate(id, { roles })!;
          return {
            id,
            name: templateName(id),
            nameEn: templateName(id, "en"),
            steps: flows[0].steps.length,
            notes,
          };
        }),
      });
    })
    .post(`${PATH}/templates/draft`, async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const project = c.req.param("id");
      access.assertMember(me, project);
      const body = (await readJson(c.req.raw)) ?? {};
      const roles = await roster.rolesOf(ctx, project);
      if (body.from === undefined) {
        const { templates, lang } = body;
        const isKnown = (id: unknown): id is string =>
          FLOW_TEMPLATE_IDS.some((known) => known === id);
        if (
          !Array.isArray(templates) ||
          !templates.length ||
          !templates.every(isKnown)
        )
          throw invalid(`templates 要選 ${FLOW_TEMPLATE_IDS.join("、")}`);
        return c.json(
          buildSet(templates, { roles, lang: lang === "en" ? "en" : "zh" }),
        );
      }
      // 從別的專案複製，也要是那邊的成員
      const from = String(body.from);
      access.assertMember(me, from);
      const source = await store.read(from);
      const wanted: unknown[] = Array.isArray(body.flowIds)
        ? body.flowIds
        : newFlows(source).map(({ id }) => id);
      const flows = source.flows.filter(
        (flow) => wanted.includes(flow.id) && hasV2(flow),
      );
      if (!flows.length) throw invalid("那個專案沒有新版流程可以複製");
      const people = await peopleMap(ctx);
      const roleOf = (id: string) => {
        const person = people.get(id);
        return person ? roleNamesIn(person, from)[0] : null;
      };
      return c.json({ ...copyFlows(flows, { roles, roleOf }), from });
    })
    .post(`${PATH}/copy-v2`, async (c) => {
      const project = c.req.param("id");
      access.assertMember(c.get("me"), project);
      const body = await readJson(c.req.raw);
      const { flows } = await store.read(project);
      const flow = flows.find(({ id }) => id === body?.flowId);
      if (!flow) throw invalid("flowId 不在這個專案的流程裡");
      const context = await roster.textContext(project, c.get("ctx"));
      const steps = flow.steps.map(({ id, name }) => ({ id, name }));
      return c.json(
        copyToV2(
          flow,
          flows.map(({ id }) => id),
          (step) =>
            toText(step, {
              ...context,
              steps,
              stepId: step.id,
              action: step.action,
            }),
        ),
      );
    });
