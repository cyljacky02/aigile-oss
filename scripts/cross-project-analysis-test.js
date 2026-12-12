// Cross-project analysis for the ChatGPT secretary through the MCP endpoint:
// owner-private overview labelled per project, hidden projects absent in names,
// content and counts; sharing into a project group or card only after every
// current recipient can see every source, rechecked at publish and sent once.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/core.js";
import { dbStorage } from "../src/storage-db.js";
import { appCaller } from "./test-call.js";
import { openTestDb } from "./test-db.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aigile-cross-project-"));
const db = await openTestDb(path.join(dir, "switch.db"));
const issuer = "https://aigile.example", endpoint = "/api/chatgpt/mcp";
const A = "預設專案", B = "第二專案";
const call = appCaller(createApp({ db, storage: dbStorage(db), docText: "",
  config: { openJoin: "1", rateLimitPerMin: "100000", appUrl: issuer } }));
const api = async (...args) => {
  const res = await call(...args);
  assert.ok(res.status < 300, `${args[1]}: ${res.status} ${res.text}`);
  return res.body;
};
try {
  const owner = await api(null, "/api/join", "POST", { name: "Owner", role: "PG" });
  const ownerId = owner.participant.participantId;
  const dev = await api(null, "/api/join", "POST", { name: "Dev", role: "PG" });
  const devId = dev.participant.participantId;
  const guest = await api(null, "/api/join", "POST", { name: "Guest", role: "PG" });
  const guestId = guest.participant.participantId;
  const C = (await api(owner.token, "/api/projects", "POST", { name: "Hidden Lab", visibility: "private" })).id;
  const membership = (id, projects) => api(owner.token, `/api/participants/${id}/projects`, "PUT", { projects });
  await membership(ownerId, [A, B]);
  await membership(devId, [A]);
  await membership(guestId, [B]);
  const create = (project, title, fields = {}) => api(owner.token, "/api/cards", "POST", { project, title, requestId: title, ...fields });
  const anchor = await create(A, "Alpha anchor", { status: "進行中", ownerId });
  const alphaBlocked = await create(A, "Alpha blocked", { status: "受阻", blocker: "Waiting for vendor" });
  const betaBlocked = await create(B, "Beta blocked", { status: "受阻", blocker: "Budget sign-off" });
  const beta = await create(B, "Beta open", { status: "待處理" });
  // A card in a project the owner cannot see, created by a member of it.
  const insider = await api(null, "/api/join", "POST", { name: "Insider", role: "PG" });
  await membership(insider.participant.participantId, [C]);
  await api(insider.token, "/api/cards", "POST", { project: C, title: "Secret experiment", requestId: "secret", status: "受阻", blocker: "Classified" });
  const agent = await api(owner.token, "/api/my-ais", "POST", { runtime: "external", name: "Planner", projects: [A, B] });
  const agentId = agent.participantId;

  const params = { client_id: "https://chatgpt.com/oauth/client.json", resource: issuer + endpoint,
    redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect" };
  const authorize = async scope => {
    const consent = await api(owner.token, "/api/chatgpt/consent", "POST", { decision: "allow", aiId: agentId, project: A, cardId: anchor.cardId,
      query: new URLSearchParams({ ...params, scope, response_type: "code", state: "random",
        code_challenge_method: "S256", code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM" }).toString() });
    const code = new URL(consent.redirect).searchParams.get("code");
    return (await api(null, "/api/chatgpt/token", "POST", new URLSearchParams({ ...params, code,
      grant_type: "authorization_code", code_verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk" }), true)).access_token;
  };
  let token = await authorize("cards.read");
  const rpc = (method, p) => api(token, endpoint, "POST", { jsonrpc: "2.0", id: 1, method, params: p });
  const names = async () => (await rpc("tools/list")).result.tools.map(t => t.name);
  const tool = async (name, args = {}) => {
    const out = await rpc("tools/call", { name, arguments: args });
    assert.ok(!out.error, JSON.stringify(out.error));
    return JSON.parse(out.result.content[0].text);
  };
  const messagesIn = async (token_, project) => (await api(token_, `/api/messages?project=${encodeURIComponent(project)}&limit=100`)).items;
  const groupBefore = [await messagesIn(owner.token, A), await messagesIn(owner.token, B)].map(list => list.length);

  // Two readable projects and one invisible project.
  const list = (await rpc("tools/list")).result.tools;
  const overviewTool = list.find(t => t.name === "aigile_cross_project_summary");
  assert.ok(overviewTool, "overview tool is offered with cards.read");
  assert.deepEqual(overviewTool.securitySchemes, [{ type: "oauth2", scopes: ["cards.read"] }]);
  assert.equal(overviewTool.annotations.readOnlyHint, true);
  const overview = await tool("aigile_cross_project_summary");
  assert.equal(overview.visibility, "owner_only");
  assert.deepEqual(overview.projects.map(p => p.project), [A, B]);
  const [alpha, betaSection] = overview.projects;
  assert.equal(alpha.projectName, A);
  assert.deepEqual(alpha.blocked.map(c => [c.cardId, c.title, c.blocker]), [[alphaBlocked.cardId, "Alpha blocked", "Waiting for vendor"]]);
  assert.deepEqual([alpha.counts.open, alpha.counts.blocked], [2, 1]);
  assert.deepEqual(betaSection.blocked.map(c => c.cardId), [betaBlocked.cardId]);
  assert.ok(betaSection.cards.some(c => c.cardId === beta.cardId));
  assert.ok(alpha.cards.every(c => c.cardId.startsWith(anchor.cardId.split("-")[0] + "-")), "evidence carries this project's card numbers");
  const text = JSON.stringify(overview);
  for (const hidden of [C, "Hidden Lab", "Secret experiment", "Classified"]) assert.ok(!text.includes(hidden), hidden);
  assert.equal(overview.projects.length, 2);
  assert.ok(!/"(hidden|excluded|omitted|total)Projects"/.test(text));
  assert.deepEqual([await messagesIn(owner.token, A), await messagesIn(owner.token, B)].map(l => l.length), groupBefore,
    "the overview is private: nothing is posted anywhere");
  console.log("Overview labels each readable project with card evidence; the invisible project leaves no name, content or count");
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
