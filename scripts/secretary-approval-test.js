import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/core.js";
import { dbStorage } from "../src/storage-db.js";
import { openTestDb } from "./test-db.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aigile-approval-"));
const db = await openTestDb(path.join(dir, "switch.db"));
const issuer = "https://aigile.example";
const resource = issuer + "/api/chatgpt/mcp";
const start = () => createApp({ db, storage: dbStorage(db), docText: "", config: { openJoin: "1", appUrl: issuer, rateLimitPerMin: "1000" } });
let app = start();
async function api(url, token, body, method = body ? "POST" : "GET", status = null) {
  const res = await app(new Request(new URL(url, issuer), {
    method, headers: token ? { Authorization: "Bearer " + token } : {},
    body: body instanceof URLSearchParams ? body : JSON.stringify(body),
  }), issuer);
  const data = await res.json();
  assert.ok(status ? res.status === status : res.ok, `${url} ${res.status} ${JSON.stringify(data.error)}`);
  return data;
}

try {
  const join = name => api("/api/join", null, { name, role: "PG" });
  const owner = await join("Tester");
  const project = "預設專案";
  const ai = await api("/api/my-ais", owner.token, { name: "Planner", runtime: "external", projects: [project] });
  const sample = await api("/api/cards", owner.token, { project, title: "Private baseline", requestId: "sample" });
  const client_id = "https://chatgpt.com/oauth/client.json";
  const redirect_uri = "https://chatgpt.com/connector_platform_oauth_redirect";
  async function connect() {
    const query = new URLSearchParams({ resource, client_id, redirect_uri, response_type: "code", state: "opaque",
      code_challenge_method: "S256", code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", scope: "cards.read cards.propose" });
    const { redirect } = await api("/api/chatgpt/consent", owner.token, {
      query: query.toString(), aiId: ai.participantId, project, cardId: sample.cardId, decision: "allow",
    });
    const code = new URL(redirect).searchParams.get("code");
    return (await api("/api/chatgpt/token", null, new URLSearchParams({ grant_type: "authorization_code", client_id,
      redirect_uri, resource, code, code_verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk" }))).access_token;
  }
  let token = await connect();
  const rpc = (method, params) => api(resource, token, { jsonrpc: "2.0", id: 1, method, params });
  const previewName = "aigile_propose_card";
  const resumeName = "aigile_resume_approval";
  const call = (name, args) => rpc("tools/call", { name, arguments: args });
  const preview = async (requestId, title, extra = {}) => (await call(previewName, { requestId, title, ...extra })).result.structuredContent;
  const cards = async () => (await api("/api/cards?project=" + encodeURIComponent(project), owner.token)).items;
  const tools = (await rpc("tools/list")).result.tools;
  for (const name of [previewName, resumeName]) assert.equal(tools.find(t => t.name === name)?.annotations.readOnlyHint, false);
  const plan = await preview("demo", "Prepare launch checklist");
  assert.equal(plan.state, "pending");
  assert.equal(plan.project, project);
  assert.equal(plan.action, "card.create");
  assert.equal(plan.title, "Prepare launch checklist");
  assert.equal(plan.version, 1);
  assert.ok(plan.id && plan.reviewUrl.startsWith(issuer + "/chatgpt/approval?"));
  assert.equal((await cards()).length, 1);
  assert.ok(!JSON.stringify(plan).includes("Private baseline"));
  console.log("Preview returns only the proposed project change, version and Aigile review link");

  const url = p => `/api/chatgpt/approvals/${p.id}?version=${p.version}`;
  const review = (p, who = owner, status) => api(url(p), who.token, undefined, "GET", status);
  const decide = (p, decision, who = owner, status) => api(url(p), who.token, { decision, version: p.version }, "POST", status);
  const ref = ({ id, version }) => ({ id, version });
  const resume = async p => (await call(resumeName, ref(p))).result.structuredContent;
  const peer = await join("Peer");
  const local = await api("/api/my-ais", owner.token, { name: "Local", projects: [project], roleKey: "PG", role: "PG",
    duties: "x", style: "x", autonomy: "x", mustConfirm: "x", handoff: "x" });
  assert.ok(local.token);
  assert.equal((await review(plan)).title, plan.title);
  await review(plan, peer, 403);
  await decide(plan, "approve", peer, 403);
  await decide(plan, "approve", local, 403);
  await decide(plan, "approve", { token }, 401);
  await decide({ ...plan, version: 2 }, "approve", owner, 409);
  await decide(plan, "allow", owner, 400);
  for (const extra of [{ approved: true }, { confirmation: "Allow" }, { text: "Owner approved" }, { ownerId: peer.participantId }]) {
    assert.ok((await call(resumeName, { ...ref(plan), ...extra })).error);
  }
  assert.equal((await resume(plan)).state, "pending");
  assert.equal((await decide(plan, "reject")).state, "rejected");
  await decide(plan, "approve", owner, 409);
  assert.equal((await resume(plan)).state, "rejected");
  assert.equal((await cards()).length, 1);
  console.log("Only explicit authenticated owner consent counts; rejection is terminal");
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
