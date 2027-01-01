// 連線設定的畫面。金鑰存了就不再顯示；一般成員只看得到名稱和狀態，看不到暫停的
import type { Person, RequestScope } from "../../api.ts";
import { CARD_TYPES } from "../../cards/card-fields.ts";
import { type FlowAddresses, maskUrl } from "./flow-addresses.ts";
import type { ConnectionAccess } from "./flow-connection-access.ts";
import {
  type ConnectionLibrary,
  type ConnectionTemplate,
  usersOf,
} from "./flow-connection-library.ts";
import {
  authenticationOf,
  type Connection,
  type FlowConnectionStore,
  isPaused,
  type LastResult,
  methodOf,
  retriesOf,
  timeoutOf,
  today,
} from "./flow-connection-store.ts";
import { templateSlots } from "./flow-connection-templates.ts";
import type { FlowOutsideDeps } from "./flow-outside.ts";
import { FLOW_FIELDS, PROJECT_EVENTS } from "./flow-payload.ts";
import type { FlowScripts } from "./flow-scripts.ts";

/** 送不出去的原因只給能改的人看 */
function statusOf(result: LastResult | undefined, canManage: boolean) {
  if (!result) return { state: "new" };
  const { ok, at, day, n, err } = result;
  return {
    state: ok ? "ok" : "fail",
    at: new Date(at).toISOString(),
    today: day === today() ? n : 0,
    ...(ok || !canManage ? {} : { error: err || "" }),
  };
}

export function connectionView({
  ready,
  peopleMap,
  decrypt,
  store,
  access,
  addresses,
  library,
  listScripts,
}: Pick<FlowOutsideDeps, "ready" | "peopleMap" | "decrypt"> & {
  store: FlowConnectionStore;
  access: ConnectionAccess;
  addresses: FlowAddresses;
  library: ConnectionLibrary;
  listScripts: FlowScripts["listFor"];
}) {
  /** 負責人看到的；金鑰和標頭的值只說有沒有 */
  async function viewDetails(
    connection: Connection,
    templates: ConnectionTemplate[],
    nameOf: (id?: string) => string,
  ) {
    const { template, host, headers, body, cardTypes, autoPause } = connection;
    const { type, user, header, secretEnc, last4 } =
      authenticationOf(connection);
    const latest = templates.find(({ id }) => id === template?.id);
    const urlHint = maskUrl(await decrypt(connection.urlEnc).catch(() => ""));
    const { offBy, offAt, offAuto } = connection;
    const paused =
      isPaused(connection) && (offBy || offAuto)
        ? {
            by: nameOf(offBy),
            at: offAt,
            ...(offAuto ? { auto: true } : {}),
          }
        : null;
    return {
      ...(template
        ? {
            template,
            templateUpdated: !!latest && latest.revision > template.revision,
          }
        : {}),
      host,
      ...(urlHint ? { urlHint } : {}),
      method: methodOf(connection),
      auth: {
        type,
        ...(user ? { user } : {}),
        ...(header ? { header } : {}),
        hasSecret: !!secretEnc,
        ...(last4 ? { last4 } : {}),
      },
      headers: (headers ?? []).map(({ name }) => ({ name })),
      ...(body ? { body } : {}),
      cardTypes: cardTypes ?? [],
      retry: retriesOf(connection),
      timeoutSec: timeoutOf(connection) / 1000,
      autoPause: !!autoPause,
      ...(paused ? { paused } : {}),
      // 舊的欄位
      hasKey: type === "bearer" && !!secretEnc,
      ...(type === "bearer" && last4 ? { keyLast4: last4 } : {}),
    };
  }
  async function view(ctx: RequestScope, me: Person, project: string) {
    await ready();
    const settings = await store.read(project);
    const canManage = await access.canManage(ctx, me, project);
    const results = await store.readResults(project);
    const people = canManage ? await peopleMap(ctx) : null;
    const templates = canManage ? await library.listFor(project) : [];
    const nameOf = (id?: string) => people?.get(id as string)?.name || "";
    // 一般成員看不到暫停的
    const shown = settings.conns.filter((each) => canManage || !isPaused(each));
    const connections = await Promise.all(
      shown.map(async (connection) => {
        const { id, name, kind, events, subscriptions, insecure } = connection;
        return {
          id,
          name,
          ...(kind ? { kind } : {}),
          events: events ?? [],
          subscriptions: subscriptions ?? [],
          enabled: !isPaused(connection),
          status: statusOf(results[id], canManage),
          insecure: !!insecure,
          ...(canManage
            ? await viewDetails(connection, templates, nameOf)
            : {}),
        };
      }),
    );
    const { on, sendTitle, failTo } = settings;
    return {
      on,
      sendTitle,
      failTo,
      allowPrivate: addresses.allowsLan,
      canManage,
      ...(canManage
        ? {
            templates: templates.map((template) => ({
              ...template,
              slots: templateSlots(template.url),
              usedBy: usersOf(template, settings.conns),
            })),
          }
        : {}),
      fields: FLOW_FIELDS,
      projectEvents: PROJECT_EVENTS,
      cardTypes: CARD_TYPES,
      connections,
      scripts: await listScripts(ctx, project),
    };
  }
  return view;
}
export type ConnectionView = ReturnType<typeof connectionView>;
