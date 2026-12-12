// Project reads use the existing AI token. Expected IDs come from creation receipts.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mock } from "node:test";
import { createApp } from "../src/core.js";
import { dbStorage } from "../src/storage-db.js";
import { appCaller } from "./test-call.js";
import { openTestDb } from "./test-db.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aigile-project-read-"));
const db = await openTestDb(path.join(dir, "switch.db"));
const start = () => appCaller(createApp({ db, storage: dbStorage(db), docText: "",
  config: { openJoin: "1", rateLimitPerMin: "10000", teamCacheMs: "0" } }));
let call = start(), id = 0;
const api = async (token, url, method, data) => {
  const r = await call(token, url, method, data);
  assert.ok(r.status < 300, `${url}: ${r.status} ${r.body?.error?.message}`);
  return r.body;
};

try {
  const project = "預設專案", hidden = "第二專案";
  const human = await api(null, "/api/join", "POST", { name: "測試負責人", role: "PO" });
  const ai = await api(human.token, "/api/my-ais", "POST", { projects: [project], roleKey: "PG", role: "PG",
    name: "查詢助手", duties: "x", style: "x", autonomy: "x", mustConfirm: "x", handoff: "x" });
  const tool = async (name, args = {}) => {
    const rpc = await api(ai.token, "/api/mcp", "POST", { jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } });
    assert.ok(!rpc.error, rpc.error?.message);
    const text = rpc.result.content[0].text;
    assert.ok(!rpc.result.isError, text);
    return JSON.parse(text);
  };
  const create = (title, fields) => api(human.token, "/api/cards", "POST", { project, title, requestId: title, ...fields });
  const blocked = await create("blocked", { status: "受阻", blocker: "等待", ownerId: human.participant.participantId });
  assert.deepEqual((await tool("aigile_inbox")).notifications, []);
  const since = (await tool("aigile_cards", { project, owner: "any" })).nextSince;
  const reply = await api(human.token, "/api/messages", "POST", { requestId: "resolved", project,
    text: "已解除", recipientIds: [], cardId: blocked.cardId });
  assert.equal(reply.cardLinked, true);
  assert.deepEqual((await tool("aigile_inbox")).notifications, []);
  assert.deepEqual((await tool("aigile_cards", { project, owner: "any", since })).items, []);
  const history = await tool("aigile_history", { project });
  assert.ok(history.messages.some(m => m.messageId === reply.messageId && m.text === "已解除"));
  console.log("unmentioned blocker and linked reply: no notices, no card change, reply in history");

  mock.timers.enable({ apis: ["Date"], now: Date.now() + 1000 });
  const expected = [blocked.cardId];
  for (let i = 1; i <= 204; i++) {
    if (i === 104) await create("invisible", { project: hidden });
    const c = await create(`visible-${i}`, i === 1 ? { ownerId: ai.participantId, status: "待處理" } : {});
    expected.push(c.cardId);
    if (i === 104 || i === 204) {
      const query = { project, owner: "any" };
      const first = await tool("aigile_cards", query);
      const next = await tool("aigile_cards", { ...query, since: first.nextSince });
      const seen = new Set([...first.items, ...next.items].map(x => x.cardId));
      console.log(`descending page + forward since: ${seen.size}/${expected.length}`);
    }
  }
  assert.deepEqual((await tool("aigile_cards")).items.map(c => c.cardId), [expected[1]]);
  const scope = { project, scope: "project" };
  const first = await tool("aigile_cards", scope);
  assert.equal(first.complete, false);
  assert.equal(first.hasMore, true);
  assert.equal(first.items.length, 100);
  assert.ok(first.nextCursor && first.lastUpdatedAt);
  assert.ok(first.items.every(c => c.status !== "受阻"));
  call = start(); // Resume from the returned cursor with no server-side session.
  const second = await tool("aigile_cards", { ...scope, cursor: first.nextCursor });
  assert.equal(second.complete, false);
  assert.equal(second.items[0].updatedAt, first.items.at(-1).updatedAt);
  const last = await tool("aigile_cards", { ...scope, cursor: second.nextCursor });
  assert.equal(last.complete, true);
  assert.equal(last.hasMore, false);
  assert.equal(last.total, expected.length);
  const cards = [...first.items, ...second.items, ...last.items];
  assert.deepEqual(cards.map(c => c.cardId).sort(), [...expected].sort());
  assert.deepEqual(last.items.filter(c => c.status === "受阻").map(c => c.cardId), [blocked.cardId]);
  console.log("project baseline: 205/205, oldest blocker on last page");

  const changes = (cursor, limit = 100) => tool("aigile_cards", { ...scope, cursor, limit });
  const idle = await changes(last.nextCursor);
  assert.equal(idle.total, 0);
  assert.equal(idle.complete, true);
  assert.equal(idle.lastUpdatedAt, last.lastUpdatedAt);
  const change = (cardId, version, status) => api(human.token, `/api/cards/${cardId}`, "PATCH", { version, status, blocker: "" });
  const released = await change(blocked.cardId, blocked.version, "進行中");
  await change(expected[1], 1, "已完成");
  const delta = await changes(idle.nextCursor, 1);
  assert.equal(delta.total, 2);
  assert.equal(delta.complete, false);
  const rest = await changes(delta.nextCursor);
  assert.equal(rest.complete, true);
  assert.deepEqual([...delta.items, ...rest.items].map(c => [c.cardId, c.status]).sort(),
    [[blocked.cardId, "進行中"], [expected[1], "已完成"]].sort());
  await change(blocked.cardId, released.version, "已完成");
  const done = await changes(rest.nextCursor);
  assert.deepEqual(done.items.map(c => [c.cardId, c.status]), [[blocked.cardId, "已完成"]]);
  assert.equal((await changes(done.nextCursor)).total, 0);
  console.log("card updates: empty checkpoint, same-timestamp unblocks and completions");
} finally {
  mock.timers.reset();
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
