// 流程可以指到誰：專案的人、AI、角色和技能。畫面、解析文字、存檔檢查用同一份，才不會各說各話
import type { People, Person, RequestScope } from "../../api.ts";
import type { Orm } from "../../db/client.ts";
import type { TextContext } from "../text/flow-mentions.ts";
import { flowSkillCatalog } from "../flow-skills.ts";
import type { FlowPeople } from "../flow-types.ts";
import { ROLES } from "../../access/roles.ts";

export interface RoleDefinition {
  key: string;
  name?: string;
  status?: string;
}
interface Deps extends FlowPeople {
  orm: Orm;
  /** 專案 → 自訂角色 */
  roleDefsMap(): Promise<Record<string, RoleDefinition[] | undefined>>;
  /** 唯讀名單、專案角色是快取，用之前要先載入 */
  memberReady(): Promise<unknown>;
}

export function flowRoster({
  orm,
  peopleMap,
  projectsOf,
  roIn,
  roleNamesIn,
  isManager,
  roleDefsMap,
  memberReady,
}: Deps) {
  /** 專案裡的人和 AI，含唯讀的 */
  async function membersOf(ctx: RequestScope, project: string) {
    await memberReady();
    const people: People = await peopleMap(ctx);
    return [...people.values()].filter(
      (person) =>
        person.status === "active" &&
        (person.kind === "human" || person.kind === "ai") &&
        projectsOf(person).includes(project),
    );
  }
  /** 能動手的：不含唯讀 */
  const writersOf = async (ctx: RequestScope, project: string) =>
    (await membersOf(ctx, project)).filter((person) => !roIn(person, project));
  const customRoles = async (project: string) =>
    ((await roleDefsMap())[project] ?? []).filter(
      ({ status }) => status !== "disabled",
    );
  const rolesHeldBy = (people: Person[], project: string) =>
    people.flatMap((person) => roleNamesIn(person, project));
  /** 可以指定的角色：內建、專案自訂、有人擔任的 */
  async function rolesOf(ctx: RequestScope, project: string) {
    return new Set(
      [
        ...ROLES.map(({ key }) => key),
        ...rolesHeldBy(await membersOf(ctx, project), project),
        ...(await customRoles(project)).map(({ key }) => key),
      ].filter(Boolean),
    );
  }

  /** 解析流程文字用的名單。viewer：看的人；他上傳、還在等審的技能也列 */
  async function textContext(
    project: string,
    ctx: RequestScope,
    viewer: Person | null = null,
  ) {
    const people = await writersOf(ctx, project);
    const names = new Map([
      ...ROLES.map(({ key }) => [key, key] as const),
      ...(await customRoles(project)).map(
        ({ key, name }) => [key, name || key] as const,
      ),
    ]);
    const roles = new Set(
      [...names.keys(), ...rolesHeldBy(people, project)].filter(Boolean),
    );
    const count = (role: string, kind: Person["kind"]) =>
      people.filter(
        (person) =>
          person.kind === kind && roleNamesIn(person, project).includes(role),
      ).length;
    return {
      people: people.map((person) => ({
        id: person.id,
        name: person.name,
        kind: person.kind,
        roles: [...new Set(roleNamesIn(person, project).filter(Boolean))],
      })),
      roles: [...roles].map((role) => ({
        id: role,
        name: names.get(role) || role,
        humans: count(role, "human"),
        ais: count(role, "ai"),
      })),
      skills: await flowSkillCatalog(
        orm,
        project,
        viewer
          ? {
              pendingBy: viewer.id,
              manage:
                viewer.kind === "human" &&
                (await isManager(ctx, viewer, project)),
            }
          : {},
      ),
    } satisfies TextContext;
  }
  return { membersOf, writersOf, rolesOf, textContext };
}
export type FlowRoster = ReturnType<typeof flowRoster>;
