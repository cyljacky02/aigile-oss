// 這次要存、要測試的連線。照範本建的，範本指定的部分不能改；換成新版範本要先用同一份設定測試成功
import { ApiError, invalid, type Person } from "../../api.ts";
import { assertAllowed, type FlowAddresses } from "./flow-addresses.ts";
import {
  type AuthenticationInput,
  type ConnectionInput,
  type ConnectionReader,
  KINDS,
} from "./flow-connection-input.ts";
import type {
  ConnectionLibrary,
  ConnectionTemplate,
} from "./flow-connection-library.ts";
import {
  authenticationOf,
  type Connection,
  type FlowSettings,
  methodOf,
} from "./flow-connection-store.ts";
import { expandTemplateUrl } from "./flow-connection-templates.ts";
import type { FlowOutsideDeps } from "./flow-outside.ts";
import { readBody } from "./flow-payload.ts";

interface Draft {
  project: string;
  me: Person;
  settings: FlowSettings;
  input: ConnectionInput;
  previous: Connection | null;
  base: string;
  /** 只是要送測試，不會存 */
  isTest?: boolean;
}

export function connectionDrafts({
  sign,
  addresses,
  library,
  reader,
}: Pick<FlowOutsideDeps, "sign"> & {
  addresses: FlowAddresses;
  library: ConnectionLibrary;
  reader: ConnectionReader;
}) {
  function checkUrl(url: unknown, base: string) {
    const checked = addresses.checkTemplate(url, base);
    assertAllowed(checked);
    return checked.url;
  }
  /** 照範本建好的，之後改設定也不能改範本指定的 */
  function assertKept(
    template: ConnectionTemplate,
    { input, previous, base }: Draft,
  ) {
    const { url, kind, auth, body } = input;
    if (url !== undefined) {
      if (template.url) throw invalid("範本固定的網址可用「換新版」更新");
      checkUrl(url, base);
    }
    if (template.kind !== "any" && kind !== undefined && kind !== template.kind)
      throw invalid("用途由範本指定");
    const isOtherHeader =
      !!template.header &&
      auth?.header !== undefined &&
      auth.header !== template.header;
    if (
      template.auth !== "any" &&
      auth !== undefined &&
      (auth?.type !== template.auth || isOtherHeader)
    )
      throw invalid("驗證方式由範本指定");
    if (
      !template.allowBodyEdit &&
      body !== undefined &&
      JSON.stringify(readBody(body, previous?.kind)) !==
        JSON.stringify(previous?.body)
    )
      throw invalid("送出內容由範本指定");
  }
  async function findTemplate({ project, input, previous }: Draft) {
    const templates = await library.listFor(project);
    const template = templates.find(({ id }) => id === input.templateId);
    if (!template) throw invalid("找不到這個連線範本");
    if (input.templateRevision !== template.revision)
      throw new ApiError(409, "TEMPLATE_CHANGED", "範本已有新版，請重新開啟");
    const used = previous?.template;
    if (
      previous &&
      (used?.id !== template.id || used.revision >= template.revision)
    )
      throw invalid("只能換成本連線範本的新版");
    return template;
  }
  function urlFrom(template: ConnectionTemplate, input: ConnectionInput) {
    if (!template.url) return input.url;
    if (input.url !== undefined) throw invalid("範本固定的網址請填寫格");
    try {
      return expandTemplateUrl(template.url, input.templateValues);
    } catch (error) {
      throw invalid((error as Error).message);
    }
  }
  /** 測試過的憑據：綁住這個人、這份設定和換之前的版本，改了任何一項就要重測 */
  const proofOf = (
    { project, me }: Draft,
    previous: Connection,
    connection: Connection,
    template: ConnectionTemplate,
    { url, auth, headers }: ConnectionInput,
  ) =>
    sign(
      "template-test|" +
        JSON.stringify([
          project,
          me.id,
          previous.id,
          previous.template?.revision,
          template.id,
          template.revision,
          url,
          connection.kind,
          methodOf(connection),
          connection.body,
          auth?.type,
          auth?.user,
          auth?.header,
          auth?.secret,
          authenticationOf(previous).secretEnc,
          headers,
          previous.headers,
        ]),
    );

  /** proof：換新版範本才有，測試成功才給前端 */
  async function prepare(
    draft: Draft,
  ): Promise<{ connection: Connection; proof?: string }> {
    const { input, previous, isTest = false } = draft;
    if (!input.templateId) {
      if (previous?.template) assertKept(previous.template, draft);
      return { connection: await reader.read({ ...draft, isTest }) };
    }
    const template = await findTemplate(draft);
    const url = checkUrl(urlFrom(template, input), draft.base);
    const given = KINDS.includes(input.kind as string) ? input.kind : "notify";
    const { header } = template;
    const auth: AuthenticationInput | null | undefined =
      template.auth === "any"
        ? input.auth
        : {
            ...input.auth,
            type: template.auth,
            ...(header ? { header } : {}),
          };
    const filled: ConnectionInput = {
      ...input,
      url,
      auth,
      kind: template.kind === "any" ? given : template.kind,
      body:
        template.allowBodyEdit && input.body !== undefined
          ? input.body
          : template.body,
    };
    const connection = await reader.read({ ...draft, input: filled, isTest });
    connection.template = template;
    if (!previous) return { connection };
    const proof = await proofOf(draft, previous, connection, template, filled);
    if (!isTest && input.templateTest !== proof)
      throw new ApiError(
        409,
        "TEMPLATE_TEST_REQUIRED",
        "換範本前要用這份設定重新測試成功",
      );
    return { connection, proof };
  }
  return { prepare };
}
export type ConnectionDrafts = ReturnType<typeof connectionDrafts>;
