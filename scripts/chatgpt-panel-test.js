// ChatGPT interactive project panel through the private plugin MCP endpoint:
// the panel template, the panel tool as a view over the summary and card tools,
// the same results from the panel and from text, and no path around approval,
// sharing limits or a read-only connection.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/core.js";
import { dbStorage } from "../src/storage-db.js";
import { openTestDb } from "./test-db.js";
import { appCaller } from "./test-call.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aigile-panel-"));
const db = await openTestDb(path.join(dir, "switch.db"));
const appUrl = "https://aigile.example", mcp = "/api/chatgpt/mcp", MIME = "text/html;profile=mcp-app";
const app = createApp({ db, storage: dbStorage(db), docText: "", config: { appUrl, openJoin: "1", rateLimitPerMin: "100000", chatgptTestTools: "1" } });
const call = appCaller(app);
const join = async name => (await call(null, "/api/join", "POST", { name, role: "PG" })).body;
const project = "預設專案", other = "第二專案";
try {
  const admin = await join("Admin"), owner = await join("Planner"), mate = await join("Mira");
  const api = async (url, method, body, user = owner) => {
    const r = await call(user.token, url, method, body);
    assert.ok(r.status < 300, `${url}: ${r.text}`);
    return r.body;
  };
  const id = owner.participant.participantId, mateId = mate.participant.participantId;
  await api(`/api/participants/${id}/projects`, "PUT", { projects: [project, other] }, admin);
  await api(`/api/participants/${mateId}/projects`, "PUT", { projects: [project] }, admin);
  const agent = await api("/api/my-ais", "POST", { runtime: "external", name: "Desk", projects: [project, other] });
  const aiId = agent.participantId;
  const sample = await api("/api/cards", "POST", { project, requestId: "sample", title: "Owner sample" });
  const blocked = await api("/api/cards", "POST", { project, requestId: "blocked", title: "Waiting on vendor", status: "受阻", blocker: "Vendor quote", ownerId: mateId }, mate);
  await api("/api/messages", "POST", { project, cardId: blocked.cardId, text: "Vendor has not replied yet", requestId: "m1" }, mate);
  const oauth = { client_id: "https://chatgpt.com/oauth/client.json", redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect", resource: appUrl + mcp };
  async function connect(scope, { card = true } = {}) {
    const query = new URLSearchParams({ ...oauth, response_type: "code", state: "opaque", scope,
      code_challenge_method: "S256", code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM" }).toString();
    const allow = await api("/api/chatgpt/consent", "POST", { decision: "allow", query, project, aiId, ...(card ? { cardId: sample.cardId } : {}) });
    const code = new URL(allow.redirect).searchParams.get("code");
    const result = await call(null, "/api/chatgpt/token", "POST", new URLSearchParams({ ...oauth, code, grant_type: "authorization_code",
      code_verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk" }), true);
    assert.equal(result.status, 200);
    return result.body.access_token;
  }
  let token = await connect("cards.read events.subscribe cards.write");
  const rpc = async (method, params) => (await call(token, mcp, "POST", { jsonrpc: "2.0", id: 1, method, params })).body;
  const run = async (name, args) => {
    const reply = await rpc("tools/call", { name, arguments: args });
    assert.ok(reply.result, JSON.stringify(reply));
    return reply.result.structuredContent ?? JSON.parse(reply.result.content[0].text);
  };
  const panel = (args = {}) => run("aigile_project_panel", args);
  const summary = (args = {}) => run("aigile_project_summary", args);
  const board = cardId => api(`/api/cards/${cardId}`, "GET", undefined, owner);
  const titled = async title => (await api(`/api/cards?project=${encodeURIComponent(project)}&scope=project&limit=200`, "GET")).items.filter(c => c.title === title);
  // Read time and the sealed continuation cursor differ per call; every fact must match.
  const without = ({ generatedAt, nextCursor, ...rest }) => rest;

  // The template is a self-contained MCP Apps resource with a declared, closed CSP.
  const init = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [MIME] } } } });
  assert.deepEqual(init.result.capabilities.resources, {});
  const [listed] = (await rpc("resources/list")).result.resources;
  assert.equal(listed.mimeType, MIME);
  assert.match(listed.uri, /^ui:\/\/aigile\/project-panel-[0-9a-f]{8}\.html$/);
  const [content] = (await rpc("resources/read", { uri: listed.uri })).result.contents;
  assert.equal(content.mimeType, MIME);
  assert.deepEqual(content._meta.ui.csp, { connectDomains: [], resourceDomains: [], frameDomains: [] });
  assert.deepEqual(content._meta["openai/widgetCSP"], { connect_domains: [], resource_domains: [], frame_domains: [], redirect_domains: [appUrl] });
  assert.equal(content._meta.ui.domain, appUrl);
  assert.match(content.text, /^<!doctype html>/);
  assert.ok(!/<script[^>]+src=|<link[^>]+href=|https?:\/\/(?!aigile)/i.test(content.text.replace(/'https?:\/\/[^']*'/g, "")), "No remote scripts, styles or hosts in the template");
  assert.ok(!/innerHTML|insertAdjacentHTML|document\.write|eval\(/.test(content.text), "Member text is never parsed as markup");
  assert.equal((await rpc("resources/read", { uri: "ui://aigile/other.html" })).error.code, -32002);
  // A chat rendered with an earlier template keeps working after an upgrade.
  const [older] = (await rpc("resources/read", { uri: "ui://aigile/project-panel-00000000.html" })).result.contents;
  assert.equal(older.uri, "ui://aigile/project-panel-00000000.html");
  assert.equal(older.text, content.text);
  // 2026-07-28 clients reject cacheable results without caching hints.
  const modern = async (method, params) => (await app(new Request("http://localhost" + mcp, { method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token, "MCP-Protocol-Version": "2026-07-28" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }), "http://localhost")).json();
  for (const [method, params, ttl] of [["server/discover", {}, 0], ["tools/list", {}, 0], ["resources/list", {}, 0],
    ["resources/templates/list", {}, 0], ["resources/read", { uri: listed.uri }, 86_400_000]]) {
    const { result } = await modern(method, params);
    assert.equal(result.resultType, "complete", method);
    assert.equal(result.ttlMs, ttl, method);
    assert.equal(result.cacheScope, "private", method);
  }
  assert.equal((await rpc("resources/read", { uri: listed.uri })).result.ttlMs, undefined);
  assert.deepEqual((await rpc("resources/templates/list")).result.resourceTemplates, []);
  console.log("The panel template is an MCP Apps resource with a closed CSP and only Aigile links");

  // The panel tool is a read-only view; the tools the panel uses are callable from it.
  const tools = Object.fromEntries((await rpc("tools/list")).result.tools.map(t => [t.name, t]));
  const tool = tools.aigile_project_panel;
  assert.equal(tool._meta.ui.resourceUri, listed.uri);
  assert.equal(tool._meta["openai/outputTemplate"], listed.uri);
  assert.deepEqual(tool.securitySchemes, [{ type: "oauth2", scopes: ["cards.read"] }]);
  assert.equal(tool.annotations.readOnlyHint, true);
  for (const name of ["aigile_project_summary", "aigile_card_context", "aigile_card_create", "aigile_card_update", "aigile_card_comment", "aigile_resume_approval"]) {
    assert.deepEqual(tools[name]._meta.ui.visibility, ["model", "app"], name);
    assert.equal(tools[name]._meta["openai/widgetAccessible"], true, name);
  }
  assert.equal(tools.aigile_card_update.annotations.destructiveHint, true);
  assert.equal(tools.aigile_test_card._meta?.ui, undefined);
  assert.equal((await rpc("tools/call", { name: "aigile_project_panel", arguments: { unknown: other } })).error.code, -32602);
  // A card or plan the connection cannot resolve to a project it may name is refused before anything else.
  for (const args of [{ cardId: "" }, { approval: { id: "x" } }, { approval: { id: "x", version: 0 } }]) {
    assert.equal((await rpc("tools/call", { name: "aigile_project_panel", arguments: args })).error.code, -32001, JSON.stringify(args));
  }
  // Any project the connection does not serve is refused alike, whether or not it exists.
  assert.equal((await rpc("tools/call", { name: "aigile_project_panel", arguments: { project: "no-such-project" } })).error.code, -32001);
  console.log("The panel tool is read-only and the card and approval tools are available to it");

  // Same scope, update time, blockers and gaps as the text summary; sources resolve to cards and messages.
  const [view, text] = [await panel(), await summary()];
  assert.equal(view.view, "aigile.project-panel");
  assert.deepEqual(without(view.summary), without(text));
  assert.equal(view.summary.project, project);
  assert.equal(view.summary.complete, true);
  assert.equal(view.summary.blockedCount, 1);
  assert.ok(view.summary.lastUpdatedAt);
  const vendor = view.summary.cards.find(c => c.cardId === blocked.cardId);
  assert.equal(vendor.blocker, "Vendor quote");
  const source = view.summary.messages.find(m => m.messageId === vendor.latestMessageId);
  assert.equal(source.text, "Vendor has not replied yet");
  assert.deepEqual(source.cardIds, [blocked.cardId]);
  assert.equal(view.links.card.replace("{cardId}", blocked.cardId), `${appUrl}/p/${encodeURIComponent(project)}/work#card/${blocked.cardId}`);
  assert.equal(view.links.message.replace("{messageId}", source.messageId), `${appUrl}/p/${encodeURIComponent(project)}/messages#msg-${source.messageId}`);
  assert.deepEqual(view.can, { create: true, update: true, comment: true, resume: true, workflows: true });
  assert.equal(view.context.project, project);
  assert.equal(view.context.secretary.participantId, aiId);
  assert.ok(view.context.members.some(m => m.name === "Mira"));
  assert.deepEqual((await panel({ cardId: blocked.cardId })).focus, { cardId: blocked.cardId });
  console.log("The panel shows the summary's own scope, update time, blockers, gaps and message sources");

  // The same create, update and comment from the panel and from text end in the same Aigile state.
  const ctx = view.context;
  const viaPanel = { project, boardVersion: ctx.boardVersion, title: "Panel checklist", next: "Draft it", requestId: "panel-create-1", confirmed: true };
  const viaText = { project, boardVersion: ctx.boardVersion, title: "Text checklist", next: "Draft it", requestId: "create-1", confirmed: true };
  // A double click sends the same request twice: one card, never two.
  // Either click may claim the request first: on Postgres they run on separate connections.
  const clicks = await Promise.all([run("aigile_card_create", viaPanel), run("aigile_card_create", viaPanel)]);
  const made = clicks.find(r => r.cardId);
  assert.ok(made, JSON.stringify(clicks));
  const again = clicks[1 - clicks.indexOf(made)];
  assert.ok(again.cardId === made.cardId || again.error === "IN_PROGRESS", JSON.stringify(again));
  assert.equal((await run("aigile_card_create", viaPanel)).duplicate, true);
  assert.equal((await titled("Panel checklist")).length, 1);
  const textMade = await run("aigile_card_create", viaText);
  const pick = c => ({ status: c.status, next: c.next, version: c.version, creator: c.createdBy.participantId, owner: c.owner?.participantId ?? null });
  assert.deepEqual(pick(await board(made.cardId)), pick(await board(textMade.cardId)));
  for (const [cardId, requestId] of [[made.cardId, "panel-update-1"], [textMade.cardId, "update-1"]]) {
    const latest = await run("aigile_card_context", { cardId });
    const done = await run("aigile_card_update", { project, cardId, version: latest.version, requestId, blocker: "Needs sign-off", status: "受阻", confirmed: true });
    assert.equal(done.error, "ACCESS_DENIED", JSON.stringify(done));
    const edited = await run("aigile_card_update", { project, cardId, version: latest.version, requestId: requestId + "b", blocker: "Needs sign-off", confirmed: true });
    assert.equal(edited.version, latest.version + 1, JSON.stringify(edited));
    const posted = await run("aigile_card_comment", { project, cardId, version: edited.version, requestId: requestId + "c", text: "Ready for review", confirmed: true });
    assert.ok(posted.messageId);
  }
  assert.deepEqual(pick(await board(made.cardId)), pick(await board(textMade.cardId)));
  const refreshed = await panel();
  const shown = id => { const c = refreshed.summary.cards.find(x => x.cardId === id); return { blocker: c.blocker, version: c.version, comment: refreshed.summary.messages.find(m => m.messageId === c.latestMessageId)?.text }; };
  assert.deepEqual(shown(made.cardId), shown(textMade.cardId));
  assert.deepEqual(shown(made.cardId), { blocker: "Needs sign-off", version: (await board(made.cardId)).version, comment: "Ready for review" });
  console.log("Create, update and comment from the panel and from text give the same result; a double click writes once");

  // Stale panel data never overwrites a newer edit; the latest state comes back for reconfirmation.
  const seen = refreshed.summary.cards.find(c => c.cardId === made.cardId);
  await api(`/api/cards/${made.cardId}`, "PATCH", { version: seen.version, title: "Panel checklist v2" }, owner);
  const late = await run("aigile_card_update", { project, cardId: made.cardId, version: seen.version, requestId: "panel-update-2", title: "Stale overwrite", confirmed: true });
  assert.equal(late.error, "VERSION_CONFLICT");
  assert.equal(late.latest.title, "Panel checklist v2");
  assert.equal((await board(made.cardId)).title, "Panel checklist v2");
  const lateComment = await run("aigile_card_comment", { project, cardId: made.cardId, version: seen.version, requestId: "panel-comment-2", text: "Stale comment", confirmed: true });
  assert.equal(lateComment.error, "VERSION_CONFLICT");
  console.log("Stale panel data returns the latest version and changes nothing");

  // Another member's card: a panel click only previews; the owner's decision in Aigile is still required.
  const before = await board(blocked.cardId);
  const foreign = await run("aigile_card_update", { project, cardId: blocked.cardId, version: before.version, requestId: "panel-update-3", next: "Call the vendor", confirmed: true });
  assert.equal(foreign.error, "APPROVAL_REQUIRED");
  const plan = foreign.approval;
  assert.ok(plan.reviewUrl.startsWith(appUrl + "/secretary/approval?"));
  const resume = () => run("aigile_resume_approval", { id: plan.id, version: plan.version });
  assert.equal((await resume()).state, "pending");
  assert.deepEqual(await board(blocked.cardId), before);
  assert.equal((await call(mate.token, `/api/secretary/approvals/${plan.id}`, "POST", { decision: "approve", version: plan.version })).status, 404);
  assert.equal((await call(token, `/api/secretary/approvals/${plan.id}`, "POST", { decision: "approve", version: plan.version })).status, 401);
  assert.deepEqual(await board(blocked.cardId), before);
  await api(`/api/secretary/approvals/${plan.id}`, "POST", { decision: "approve", version: plan.version });
  const [first, second] = await Promise.all([resume(), resume()]);
  assert.ok([first.state, second.state].includes("completed"));
  assert.equal((await resume()).state, "completed");
  const after = await board(blocked.cardId);
  assert.equal(after.next, "Call the vendor");
  assert.equal(after.version, before.version + 1);
  console.log("A change to another member's card from the panel waits for the owner's approval in Aigile and runs once");

  // A workflow plan previewed in text is shown in the panel with its steps; applying it still needs the owner in Aigile.
  await api("/api/members/matrix", "PUT", { changes: [{ id, leaderOf: [project] }] }, admin);
  await api(`/api/my-ais/${aiId}/secretary`, "PUT", { preset: "Manager", projects: [project, other] });
  const flow = { id: "delivery", name: "Delivery", steps: [
    { id: "dev", name: "Build", action: "develop", assignee: { kind: "role", id: "PG" }, dependsOn: [] },
    { id: "ok", name: "Sign-off", action: "custom", assignee: { kind: "role", id: "PO" }, dependsOn: ["dev"],
      conditions: { pass: [{ id: "a1", type: "approve", who: [{ kind: "lead" }], back: { to: "dev", max: 2 } }] } }] };
  const flowPlan = await run("aigile_workflow_preview", { requestId: "panel-flow-1", flow });
  assert.equal(flowPlan.state, "pending", JSON.stringify(flowPlan));
  assert.deepEqual((await panel({ approval: { id: flowPlan.id, version: flowPlan.version } })).focus.approval, { id: flowPlan.id, version: flowPlan.version });
  const shownPlan = await run("aigile_resume_approval", { id: flowPlan.id, version: flowPlan.version });
  assert.equal(shownPlan.state, "pending");
  assert.deepEqual(shownPlan.change.preview.steps.map(st => [st.name, st.after.map(a => a.name)]), [["Build", []], ["Sign-off", ["Build"]]]);
  assert.equal((await run("aigile_workflow_read", {})).revision, 0, "nothing is applied before the owner decides in Aigile");
  await api(`/api/my-ais/${aiId}/secretary`, "PUT", { preset: "Assistant", projects: [project, other] });
  console.log("A workflow plan opened in the panel shows its steps and stays unapplied until the owner decides");

  // Sharing limits apply to the panel exactly as to the text summary.
  const sharing = categories => api(`/api/my-ais/${aiId}/external-sharing`, "PUT", { categories });
  await sharing(["projects", "cards"]);
  const limited = await panel(), limitedText = await summary();
  assert.deepEqual(without(limited.summary), without(limitedText));
  assert.deepEqual(limited.summary.gaps.map(g => [g.stream, g.reason]).sort(), [["messages", "not_shared"], ["workflows", "not_shared"]]);
  assert.equal(limited.summary.complete, false);
  assert.deepEqual(limited.summary.messages, []);
  assert.ok(!JSON.stringify(limited).includes("Vendor has not replied yet"));
  assert.deepEqual(limited.can, { create: true, update: true, comment: false, resume: true, workflows: false });
  // Cards withheld: nothing about cards is known, but the project itself is shared, so its name still titles the panel.
  // A connection with a test card stops serving once cards are withheld, so this one has none, like a real ChatGPT connection.
  token = await connect("cards.read events.subscribe cards.write", { card: false });
  await sharing(["projects", "messages"]);
  const noCards = await panel();
  assert.deepEqual(without(noCards.summary), without(await summary()));
  assert.equal(noCards.summary.complete, false);
  assert.equal(noCards.summary.blockedCount, null);
  assert.equal(noCards.summary.cards, null, "withheld cards are unknown, not an empty list");
  assert.ok(noCards.summary.gaps.some(g => g.stream === "cards" && g.reason === "not_shared"));
  assert.equal(noCards.context, null);
  assert.ok(view.context.projectName);
  assert.equal(noCards.projectName, view.context.projectName);
  await sharing(["projects", "cards", "workflows", "messages", "knowledge", "documents"]);
  console.log("Sharing limits reach the panel as the same gaps as the text summary");

  // A delegation without the summary hides the panel along with the text summary.
  const secretary = body => api(`/api/my-ais/${aiId}/secretary`, "PUT", body);
  await secretary({ preset: "Custom", actions: ["read", "monitor"], projects: [project, other] });
  const hidden = Object.keys(Object.fromEntries((await rpc("tools/list")).result.tools.map(t => [t.name, 1])));
  assert.ok(!hidden.includes("aigile_project_panel") && !hidden.includes("aigile_project_summary"));
  assert.equal((await rpc("tools/call", { name: "aigile_project_panel", arguments: {} })).error.code, -32602);
  await secretary({ preset: "Observer", projects: [project, other] });
  const observed = await panel();
  assert.deepEqual(observed.can, { create: false, update: false, comment: false, resume: true, workflows: true });
  const refused = await run("aigile_card_create", { ...viaPanel, requestId: "panel-create-observer", title: "Observer attempt" });
  assert.equal(refused.error, "ACCESS_DENIED");
  assert.equal((await titled("Observer attempt")).length, 0);
  await secretary({ preset: "Assistant", projects: [project, other] });
  console.log("Delegation limits apply to the panel and to every action it offers");

  // A read-only connection shows the panel without any way to write.
  token = await connect("cards.read");
  const count = async () => (await api(`/api/cards?project=${encodeURIComponent(project)}&scope=project&limit=200`, "GET")).items.length;
  const cardsBefore = await count();
  const readOnly = await panel();
  assert.deepEqual(readOnly.can, { create: false, update: false, comment: false, resume: false, workflows: true });
  assert.equal(readOnly.context, null);
  assert.deepEqual(without(readOnly.summary), without(await summary()));
  for (const name of ["aigile_card_create", "aigile_card_update", "aigile_card_comment", "aigile_resume_approval"]) {
    assert.equal((await rpc("tools/call", { name, arguments: { ...viaPanel, requestId: "panel-ro-" + name } })).error?.code, -32602, name);
  }
  assert.equal(await count(), cardsBefore);
  console.log("A read-only connection shows the panel and cannot write through it");

  // Every panel read is recorded like the text summary.
  const history = (await api(`/api/my-ais/${aiId}/secretary/activity?limit=200`, "GET")).items;
  assert.ok(history.filter(e => e.action === "secretary.summary").length >= 8);
  assert.ok(history.every(e => e.agentId === aiId && e.ownerId === id));
  console.log("Panel reads are in the activity history as summaries");
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
