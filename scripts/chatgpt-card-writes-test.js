import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/core.js";
import { dbStorage } from "../src/storage-db.js";
import { openTestDb } from "./test-db.js";
import { appCaller } from "./test-call.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aigile-card-write-"));
const db = await openTestDb(path.join(dir, "switch.db"));
const appUrl = "https://aigile.example", mcp = "/api/chatgpt/mcp";
const start = () => appCaller(createApp({ db, storage: dbStorage(db), docText: "", config: { appUrl, openJoin: "1", rateLimitPerMin: "10000" } }));
let call = start();
const join = async name => (await call(null, "/api/join", "POST", { name, role: "PG" })).body;
const project = "預設專案";
try {
  const admin = await join("Admin"), owner = await join("Planner");
  const api = async (url, method, body, user = owner) => {
    const r = await call(user.token, url, method, body);
    assert.ok(r.status < 300, `${url}: ${r.text}`);
    return r.body;
  };
  const id = owner.participant.participantId;
  await api(`/api/participants/${id}/projects`, "PUT", { projects: [project, "第二專案"] }, admin);
  const agent = await api("/api/my-ais", "POST", { runtime: "external", name: "Desk", projects: [project, "第二專案"] });
  const aiId = agent.participantId;
  const sample = await api("/api/cards", "POST", { project, requestId: "sample", title: "Private sample" });
  const oauth = { client_id: "https://chatgpt.com/oauth/client.json", redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect", resource: appUrl + mcp };
  async function connect() {
    const query = new URLSearchParams({ ...oauth, response_type: "code", state: "opaque", scope: "cards.read cards.write",
      code_challenge_method: "S256", code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM" }).toString();
    const allow = await api("/api/chatgpt/consent", "POST", { decision: "allow", query, project, aiId, cardId: sample.cardId });
    const code = new URL(allow.redirect).searchParams.get("code");
    const result = await call(null, "/api/chatgpt/token", "POST", new URLSearchParams({ ...oauth, code, grant_type: "authorization_code",
      code_verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk" }), true);
    assert.equal(result.status, 200);
    return result.body.access_token;
  }
  const token = await connect();
  const rpc = async (method, params) => (await call(token, mcp, "POST", { jsonrpc: "2.0", id: 1, method, params })).body;
  const run = async (name, args) => {
    const reply = await rpc("tools/call", { name, arguments: args });
    assert.ok(reply.result, JSON.stringify(reply));
    return reply.result.structuredContent;
  };
  const tools = async () => (await rpc("tools/list")).result.tools;
  const context = args => run("aigile_card_context", args);
  const create = args => run("aigile_card_create", args);
  const board = cardId => api(`/api/cards/${cardId}`, "GET", undefined, admin);
  const info = await context({});
  assert.equal(info.project, project);
  assert.ok(Number.isInteger(info.version));
  assert.equal((await tools()).find(t => t.name === "aigile_card_create").annotations.readOnlyHint, false);
  const input = { project, version: info.version, requestId: "create-1", title: "Release checklist", publish: true };
  const created = await create(input);
  assert.ok(created.cardId, JSON.stringify(created));
  const card = await board(created.cardId);
  assert.equal(card.title, input.title);
  assert.equal(card.createdBy.participantId, aiId);
  assert.equal(card.status, created.status);
  assert.equal(card.version, created.version);
  console.log("Delegated write returns the real board number, status and external author");
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
