// 連線範本：內建的、全平台的、專案自己的。範本只存網址格式和怎麼送，不存金鑰
import { Hono } from "hono";
import {
  ApiError,
  type ApiEnv,
  invalid,
  type Person,
  type ReadJson,
} from "../../api.ts";
import type { FlowAddresses } from "./flow-addresses.ts";
import type { ConnectionAccess } from "./flow-connection-access.ts";
import { AUTH_TYPES, isUsableHeader, KINDS } from "./flow-connection-input.ts";
import type { FlowConnectionStore } from "./flow-connection-store.ts";
import {
  BUILTIN_CONNECTION_TEMPLATES,
  readTemplateUrl,
} from "./flow-connection-templates.ts";
import type { FlowOutsideDeps } from "./flow-outside.ts";
import { type PayloadBody, readBody, readText } from "./flow-payload.ts";

const MAX_NAME = 40;
const MAX_TEMPLATES = 20;
/** 全平台的異動，記在這個專案代號 */
const PLATFORM = "all";

export interface ConnectionTemplate {
  id: string;
  /** 改一次加一 */
  revision: number;
  name: string;
  /** builtin、platform、project */
  scope: string;
  /** 空的表示網址自己填；{名稱} 是填寫格 */
  url: string;
  host?: string;
  kind: string;
  auth: string;
  header?: string;
  body: PayloadBody;
  allowBodyEdit: boolean;
}
const BUILTIN = BUILTIN_CONNECTION_TEMPLATES as ConnectionTemplate[];
/** null 是全平台的 */
type Owner = string | null;

const keyOf = (project: Owner) =>
  project === null ? "flowExtTemplates" : `flowExtTemplates:${project}`;
const changed = () =>
  new ApiError(409, "TEMPLATE_CHANGED", "範本已有新版，請重新開啟");
/** 用這個範本的連線 */
export const usersOf = (
  template: ConnectionTemplate,
  connections: { id: string; name: string; template?: { id: string } }[],
) =>
  connections
    .filter((connection) => connection.template?.id === template.id)
    .map(({ id, name }) => ({ id, name }));

export function connectionLibrary({
  getJson,
  setJson,
  randId,
  readJson,
  store,
  access,
  addresses,
}: Pick<FlowOutsideDeps, "getJson" | "setJson" | "randId"> & {
  readJson: ReadJson;
  store: FlowConnectionStore;
  access: ConnectionAccess;
  addresses: FlowAddresses;
}) {
  const readSaved = async (project: Owner) =>
    (await getJson<ConnectionTemplate[]>(keyOf(project))) || [];
  /** 專案可以用的 */
  const listFor = async (project: string) => [
    ...BUILTIN,
    ...(await readSaved(null)),
    ...(await readSaved(project)),
  ];
  const listUsers = async (project: Owner) =>
    project === null ? store.listAll() : (await store.read(project)).conns;

  function readInput(
    input: Record<string, unknown>,
    project: Owner,
    others: ConnectionTemplate[],
    isNew: boolean,
    base: string,
  ) {
    const name = readText(input.name, MAX_NAME + 1);
    if (
      !name ||
      name.length > MAX_NAME ||
      others.some((other) => other.name === name)
    )
      throw invalid("範本名稱須為 1～40 字，不能重複");
    if (isNew && others.length >= MAX_TEMPLATES)
      throw invalid("最多 20 個自訂範本");
    const kind = input.kind as string;
    const auth = input.auth as string;
    if (![...KINDS, "any"].includes(kind) || !AUTH_TYPES.includes(auth))
      throw invalid("請選用途與驗證方式");
    if (
      ["secret", "headers", "password", "key"].some(
        (field) => input[field] !== undefined,
      )
    )
      throw invalid("範本不能存金鑰、密碼或標頭值");
    const header = auth === "header" ? readText(input.header, 65) : "";
    if (auth === "header" && !isUsableHeader(header))
      throw invalid("請填可自訂的標頭名稱");
    const url: { url: string; host?: string } = readTemplateUrl(
      input.url,
      (value: string) => addresses.checkTemplate(value, base),
      invalid,
    );
    const body = readBody(input.body, kind === "any" ? "act" : kind);
    if (!body) throw invalid("請選預設送出內容");
    return {
      name,
      scope: project === null ? "platform" : "project",
      ...url,
      kind,
      auth,
      ...(header ? { header } : {}),
      body,
      allowBodyEdit: input.allowBodyEdit === true,
    };
  }
  /** id 是 null 就新增 */
  async function save(
    me: Person,
    project: Owner,
    id: string | null,
    input: Record<string, unknown>,
    base: string,
  ) {
    const list = await readSaved(project);
    const previous = id ? list.find((each) => each.id === id) : undefined;
    if (id && !previous)
      throw new ApiError(404, "NOT_FOUND", "找不到可修改的範本");
    if (previous && input.revision !== previous.revision) throw changed();
    const others = list.filter((each) => each !== previous);
    const values = readInput(input, project, others, !previous, base);
    const saved: ConnectionTemplate = {
      id: previous?.id || randId("tpl"),
      revision: (previous?.revision || 0) + 1,
      ...values,
    };
    const next = previous
      ? list.map((each) => (each === previous ? saved : each))
      : [...list, saved];
    await setJson(keyOf(project), next);
    await store.record(
      project ?? PLATFORM,
      me,
      `${me.name} ${previous ? "修改" : "新增"}連線範本「${saved.name}」`,
    );
    return saved;
  }
  async function remove(me: Person, project: Owner, id: string) {
    const list = await readSaved(project);
    const found = list.find((each) => each.id === id);
    if (!found) throw new ApiError(404, "NOT_FOUND", "找不到可刪除的範本");
    const count = usersOf(found, await listUsers(project)).length;
    if (count)
      throw new ApiError(409, "TEMPLATE_IN_USE", `還有 ${count} 條連線在用`);
    await setJson(
      keyOf(project),
      list.filter((each) => each !== found),
    );
    const line = `${me.name} 刪除連線範本「${found.name}」`;
    await store.record(project ?? PLATFORM, me, line);
    return { removed: id };
  }

  const PLATFORM_PATH = "/api/flow-ext/templates";
  const PROJECT_PATH = "/api/projects/:id/flow-ext/templates";
  const routes = new Hono<ApiEnv>()
    // 內建的一起列，只能複製
    .get(PLATFORM_PATH, async (c) => {
      await access.assertAdmin(c);
      const users = await listUsers(null);
      const list = [...(await readSaved(null)), ...BUILTIN];
      const items = list.map((template) => ({
        ...template,
        usedBy: usersOf(template, users),
      }));
      return c.json({ items });
    })
    .post(PLATFORM_PATH, async (c) => {
      await access.assertAdmin(c);
      const input = await readJson(c.req.raw);
      return c.json(await save(c.get("me"), null, null, input, c.env.base));
    })
    .put(`${PLATFORM_PATH}/:templateId`, async (c) => {
      await access.assertAdmin(c);
      const id = c.req.param("templateId");
      const input = await readJson(c.req.raw);
      return c.json(await save(c.get("me"), null, id, input, c.env.base));
    })
    .delete(`${PLATFORM_PATH}/:templateId`, async (c) => {
      await access.assertAdmin(c);
      return c.json(await remove(c.get("me"), null, c.req.param("templateId")));
    })
    .post(PROJECT_PATH, async (c) => {
      const project = await access.openToManage(c);
      const input = await readJson(c.req.raw);
      return c.json(await save(c.get("me"), project, null, input, c.env.base));
    })
    .put(`${PROJECT_PATH}/:templateId`, async (c) => {
      const project = await access.openToManage(c);
      const id = c.req.param("templateId");
      const input = await readJson(c.req.raw);
      return c.json(await save(c.get("me"), project, id, input, c.env.base));
    })
    .delete(`${PROJECT_PATH}/:templateId`, async (c) => {
      const project = await access.openToManage(c);
      return c.json(
        await remove(c.get("me"), project, c.req.param("templateId")),
      );
    });
  return { routes, listFor };
}
export type ConnectionLibrary = ReturnType<typeof connectionLibrary>;
