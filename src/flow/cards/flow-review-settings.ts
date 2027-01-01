// 審查要看的流程設定：哪幾步要審、有哪些程式庫。專案沒設流程是 null
import type { flowSettings } from "../settings/flow-settings.ts";

type ForProjects = ReturnType<typeof flowSettings>["forProjects"];
type Scope = Parameters<ForProjects>[1];

export function flowReviewSettings(forProjects: ForProjects) {
  async function configured(project: string, ctx?: Scope) {
    const definition = (await forProjects([project], ctx))[project];
    return definition?.mode === "configured" ? definition : null;
  }
  return {
    flowReposOf: async (project: string, ctx?: Scope) =>
      (await configured(project, ctx))?.repositories ?? null,
    async projectFlowReview(project: string) {
      const definition = await configured(project);
      if (!definition) return null;
      const { revision, flows } = definition;
      return {
        revision,
        steps: flows.flatMap((flow) =>
          flow.steps
            .filter(({ review }) => review)
            .map(({ id, name, review }) => ({
              flowId: flow.id,
              flowName: flow.name,
              stepId: id,
              name,
              review,
            })),
        ),
      };
    },
  };
}
