// 發訊息和附件：權限、內容的樣子、檔案，以及送出之後的門鈴、即時通道和推播
import type { Base } from "./core-base.ts";
import type { Access } from "./core-access.ts";
import type { CloudAi } from "../cloud/cloud-ai.ts";
import { doorbell } from "../messages/doorbell.ts";
import { fileAudit } from "../files/file-audit.ts";
import { fileTtl } from "../files/file-ttl.ts";
import { MAX_TOTAL_BYTES } from "../files/files.ts";
import type { flowCards } from "../flow/cards/flow-cards.ts";
import type { flowOutside } from "../flow/outside/flow-outside.ts";
import type { forceStop } from "../ai/force-stop.ts";
import { livePush } from "../messages/live-push.ts";
import { messageAccess } from "../access/message-access.ts";
import { messageFiles } from "../files/message-files.ts";
import {
  MAX_TEXT,
  messageSender,
  type SendMessage,
} from "../messages/message-send.ts";
import { messageViews } from "../messages/message-view.ts";
import { blockCounter } from "../messages/post-format.ts";
import { type push, pushAsked } from "../messages/push.ts";
import { failureOf } from "../db/client.ts";

/** 後面的模組才有的 */
interface Later {
  approvalsFor: ReturnType<typeof flowCards>["forMessages"];
  deliveriesFor: ReturnType<typeof flowOutside>["messageStatements"];
  readStopped: ReturnType<typeof forceStop>["all"];
  wakeCloud: CloudAi["wake"];
  notify: ReturnType<typeof push>["notify"];
}

export function coreMessages(base: Base, access: Access, later: Later) {
  const { live, background, settings } = base;
  const { projects, visibility, memberReady } = access;
  const shared = { ...base.tools, ...access.tools };
  const { orm, isWorkspaceAdmin, workspaceOf } = shared;
  const { find } = projects;

  const bell = doorbell({
    live,
    background,
    readStopped: later.readStopped,
    wakeCloud: later.wakeCloud,
  });
  const seen = messageAccess({
    ...shared,
    projectRows: projects.rows,
    accessList: visibility.listOf,
  });
  const pushed = livePush({
    ...shared,
    live,
    findProject: find,
    canDiscover: visibility.canDiscover,
    canSee: seen.canSee,
  });
  const view = messageViews({ ...shared, approvalsFor: later.approvalsFor });
  const sender = messageSender({
    ...shared,
    assertNoSecret: access.secrets.assertNone,
    countBlocked: blockCounter(orm),
    findProject: (name, me) =>
      projects
        .rows()
        .find(
          (project) =>
            visibility.canDiscover(project, me) &&
            (project.name === name || project.id === name),
        ),
    memberReady,
    deliveriesFor: later.deliveriesFor,
    access: seen,
    view,
    ring: bell.ring,
    push: pushAsked({ notify: later.notify, background, find }),
    showLive: (...args) =>
      pushed
        .message(...args)
        .catch((error: Error) =>
          console.error("live push failed:", failureOf(error)),
        ),
  });
  const createMessage: SendMessage = sender.send;

  const ttl = fileTtl({ ...shared, hostHours: settings.fileTtlHours });
  const { audit, routes: auditRoutes } = fileAudit({
    ...shared,
    accessList: visibility.listOf,
    isAdmin: (me, people) =>
      isWorkspaceAdmin(me) ||
      (workspaceOf(me) === "default" && shared.adminOf.is(people, me)),
  });
  const files = messageFiles({
    ...shared,
    storage: base.storage ?? undefined,
    maxTotalBytes: settings.fileMaxTotalBytes ?? MAX_TOTAL_BYTES,
    maxText: MAX_TEXT,
    access: seen,
    createMessage,
    audit,
    ttl,
  });
  return {
    bell,
    pushed,
    access: seen,
    view,
    createMessage,
    assertQuotable: sender.assertQuotable,
    ttl,
    audit,
    files,
    routes: [ttl.routes, auditRoutes, files.routes],
  };
}
export type Messages = ReturnType<typeof coreMessages>;
