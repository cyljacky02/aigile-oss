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
  const admin = await api(null, "/api/join", "POST", { name: "Admin", role: "PG" });
  const owner = await api(null, "/api/join", "POST", { name: "Owner", role: "PG" });
  const ownerId = owner.participant.participantId;
  const dev = await api(null, "/api/join", "POST", { name: "Dev", role: "PG" });
  const devId = dev.participant.participantId;
  const guest = await api(null, "/api/join", "POST", { name: "Guest", role: "PG" });
  const guestId = guest.participant.participantId;
  const C = (await api(admin.token, "/api/projects", "POST", { name: "Hidden Lab", visibility: "private" })).id;
  const membership = (id, projects) => api(admin.token, `/api/participants/${id}/projects`, "PUT", { projects });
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

  // Sharing needs cards.write: a read-only connection cannot preview or publish.
  assert.ok(!(await names()).some(n => n.startsWith("aigile_cross_project_share")));
  const refused = await rpc("tools/call", { name: "aigile_cross_project_share_publish", arguments: { projects: [A], targetProject: A, previewId: "x" } });
  assert.ok(refused.error);
  token = await authorize("cards.read cards.write");
  assert.ok((await names()).includes("aigile_cross_project_share_publish"));
  const preview = args => tool("aigile_cross_project_share_preview", args);
  const publish = args => tool("aigile_cross_project_share_publish", args);
  const resume = plan => tool("aigile_resume_approval", { id: plan.id, version: plan.version });
  const decide = plan => api(owner.token, `/api/secretary/approvals/${plan.id}`, "POST", { decision: "approve", version: plan.version });
  // Publishing asks; only the owner's approval in Aigile and a resume send it.
  const share = async args => {
    const asked = await publish(args);
    if (asked.error) return asked;
    assert.equal(asked.published, false, JSON.stringify(asked));
    assert.equal(asked.approval.state, "pending");
    assert.ok(asked.approval.reviewUrl.includes(asked.approval.id));
    await decide(asked.approval);
    const done = await resume(asked.approval);
    return done.state === "completed" ? { ...done.result, approval: asked.approval } : done;
  };

  // Dev reads the target group but cannot see Beta, so Beta is blocked and nothing gets an id.
  const mixed = await preview({ projects: [A, B], targetProject: A });
  assert.equal(mixed.publishable, false);
  assert.equal(mixed.previewId, null);
  assert.equal(mixed.text, null);
  assert.deepEqual(mixed.sections, [{ project: A, status: "publishable" },
    { project: B, status: "blocked", reason: "recipients_cannot_see_source", recipientsWithoutAccess: 1 }]);
  const forced = await publish({ projects: [A, B], targetProject: A, previewId: "0".repeat(40) });
  assert.equal(forced.error, "PREVIEW_STALE");
  // A hidden or unknown source or target is refused before anything is read, the same way, and never echoed back.
  const refusal = async args => JSON.stringify(await rpc("tools/call", { name: "aigile_cross_project_share_preview", arguments: args }));
  for (const args of [{ projects: [A, C], targetProject: A }, { projects: [A], targetProject: C }]) {
    const hidden = await refusal(args);
    assert.equal(hidden, JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32001, message: "Access denied" } }));
    assert.equal(hidden, await refusal(JSON.parse(JSON.stringify(args).replace(JSON.stringify(C), '"Nowhere"'))));
  }
  assert.equal((await preview({ projects: [A], targetProject: A, targetCardId: anchor.cardId })).error, "TARGET_UNAVAILABLE");
  assert.equal((await preview({ projects: [A], targetProject: A, note: "from my private chat" })).error, "INVALID_ARGUMENTS");
  assert.deepEqual([await messagesIn(owner.token, A), await messagesIn(owner.token, B)].map(l => l.length), groupBefore);
  console.log("Preview blocks sources some recipient cannot see and unknown sources or targets; nothing is sent");

  // Re-select the safe scope: Alpha only.
  const safe = await preview({ projects: [A], targetProject: A });
  assert.equal(safe.publishable, true);
  assert.match(safe.previewId, /^[0-9a-f]{40}$/);
  assert.deepEqual(safe.target, { project: A });
  assert.ok(safe.text.includes(alphaBlocked.cardId) && safe.text.includes("Waiting for vendor"));
  for (const other of [B, "Beta blocked", "Budget sign-off", betaBlocked.cardId, C, "Secret experiment"]) assert.ok(!safe.text.includes(other), other);
  // A confirmation relayed by the model is not an approval: nothing is sent until the owner decides in Aigile.
  const asked = await publish({ projects: [A], targetProject: A, previewId: safe.previewId });
  assert.equal(asked.published, false);
  assert.equal(asked.approval.change.text, safe.text, "the owner reviews the exact text");
  assert.equal((await resume(asked.approval)).state, "pending");
  assert.equal((await messagesIn(owner.token, A)).length, groupBefore[0], "nothing sent before the owner's approval");
  const sent = await share({ projects: [A], targetProject: A, previewId: safe.previewId });
  assert.equal(sent.published, true, JSON.stringify(sent));
  const again = await publish({ projects: [A], targetProject: A, previewId: safe.previewId });
  assert.deepEqual([again.published, again.messageId], [true, sent.messageId]);
  const posted = (await messagesIn(owner.token, A)).filter(m => m.messageId === sent.messageId);
  assert.equal(posted.length, 1);
  assert.equal((await messagesIn(owner.token, A)).length, groupBefore[0] + 1, "sent exactly once");
  assert.equal(posted[0].author.participantId, agentId);
  assert.equal(posted[0].text, safe.text);
  assert.ok((await messagesIn(dev.token, A)).some(m => m.messageId === sent.messageId), "the group member receives it");
  assert.ok(!(await call(guest.token, `/api/messages?project=${encodeURIComponent(A)}&limit=100`)).text.includes(sent.messageId),
    "someone outside the target cannot read it");
  console.log("The safe re-selection publishes once as the secretary, with no other project's content");

  // A card target reaches the card's project group and links to the card.
  const onCard = await preview({ projects: [A], targetCardId: anchor.cardId });
  assert.deepEqual(onCard.target, { project: A, cardId: anchor.cardId });
  const commented = await share({ projects: [A], targetCardId: anchor.cardId, previewId: onCard.previewId });
  assert.equal(commented.published, true);
  const detail = await api(owner.token, `/api/cards/${anchor.cardId}`);
  assert.ok(JSON.stringify(detail).includes(commented.messageId));

  // Recipients change after the preview: Beta's group gains a member who cannot see Alpha.
  const toBeta = await preview({ projects: [A], targetProject: B });
  assert.equal(toBeta.publishable, false, "Guest is in Beta but not Alpha");
  await membership(guestId, [A, B]);
  const ready = await preview({ projects: [A], targetProject: B });
  assert.equal(ready.publishable, true);
  await membership(guestId, [A]);
  const outsider = await api(null, "/api/join", "POST", { name: "Late", role: "PG" });
  await membership(outsider.participant.participantId, [B]);
  const stale = await publish({ projects: [A], targetProject: B, previewId: ready.previewId });
  assert.equal(stale.error, "PREVIEW_STALE");
  assert.deepEqual(stale.sections, [{ project: A, status: "blocked", reason: "recipients_cannot_see_source", recipientsWithoutAccess: 1 }]);
  assert.equal((await messagesIn(owner.token, B)).length, groupBefore[1]);
  await membership(outsider.participant.participantId, [A, B]);
  const rejudged = await share({ projects: [A], targetProject: B, previewId: ready.previewId });
  assert.equal(rejudged.published, true, "once everyone can see the source, the same preview may go out");
  assert.equal((await messagesIn(owner.token, B)).length, groupBefore[1] + 1);
  // Cross-check through the board itself: whoever can read the publication can open its source card.
  let readers = 0;
  for (const person of [admin, owner, dev, guest, insider, outsider]) {
    const seen = await call(person.token, `/api/messages?project=${encodeURIComponent(B)}&limit=100`);
    if (!seen.text.includes(rejudged.messageId)) continue;
    readers++;
    assert.equal((await call(person.token, `/api/cards/${alphaBlocked.cardId}`)).status, 200, person.participant.name);
  }
  assert.equal(readers, 3, "admin, owner and the late member read it; dev, guest and the insider do not");
  console.log("A membership change after the preview is judged again at publish");

  // A change after the owner's approval is judged again at sending: the plan ends and nothing goes out.
  await create(A, "Alpha second blocker", { status: "受阻", blocker: "Waiting for legal" });
  const late = await preview({ projects: [A], targetProject: A });
  const lateAsk = await publish({ projects: [A], targetProject: A, previewId: late.previewId });
  await decide(lateAsk.approval);
  const lateCard = await api(owner.token, `/api/cards/${anchor.cardId}`);
  await api(owner.token, `/api/cards/${anchor.cardId}`, "PATCH", { status: "受阻", blocker: "New blocker", version: lateCard.version });
  const lateCountBefore = (await messagesIn(owner.token, A)).length;
  assert.equal((await resume(lateAsk.approval)).state, "invalidated");
  assert.equal((await messagesIn(owner.token, A)).length, lateCountBefore, "nothing sent after the content changed");
  console.log("Content that changed after the owner's approval is not sent");

  // Content that changed since the preview is not published under the old confirmation.
  const before = await preview({ projects: [A], targetProject: A });
  const card = await api(owner.token, `/api/cards/${alphaBlocked.cardId}`);
  await api(owner.token, `/api/cards/${alphaBlocked.cardId}`, "PATCH", { blocker: "Vendor replied", version: card.version });
  assert.equal((await publish({ projects: [A], targetProject: A, previewId: before.previewId })).error, "PREVIEW_STALE");

  // RBAC: read-only in the target leaves the secretary an Observer there.
  await api(admin.token, "/api/members/matrix", "PUT", { changes: [{ id: ownerId, readOnlyIn: [B] }] });
  assert.equal((await preview({ projects: [A], targetProject: B })).error, "TARGET_UNAVAILABLE");
  await api(admin.token, "/api/members/matrix", "PUT", { changes: [{ id: ownerId, readOnlyIn: [] }] });

  // Sharing policy: a project the workspace keeps from ChatGPT disappears as a source and a target.
  await api(admin.token, "/api/workspace/external-sharing", "PUT", { enabled: true, services: ["chatgpt"], projects: [A],
    categories: ["projects", "cards", "workflows", "messages", "knowledge", "documents"] });
  const limited = await tool("aigile_cross_project_summary");
  assert.deepEqual(limited.projects.map(p => p.project), [A]);
  assert.ok(!JSON.stringify(limited).includes("Beta"));
  for (const args of [{ projects: [B], targetProject: A }, { projects: [A], targetProject: B }]) {
    assert.equal(await refusal(args), JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32001, message: "Access denied" } }));
  }
  console.log("Changed content, read-only targets and the sharing policy stop publication");

  const activity = (await api(owner.token, `/api/my-ais/${agentId}/secretary/activity?limit=100`)).items;
  const kinds = new Set(activity.map(i => `${i.action}:${i.result}`));
  for (const k of ["secretary.cross_project.summary:allowed", "secretary.cross_project.preview:refused", "secretary.cross_project.preview:allowed",
    "secretary.cross_project.publish:allowed", "secretary.cross_project.publish:refused", "secretary.approval.request:allowed",
    "secretary.approval.approve:allowed"]) assert.ok(kinds.has(k), k);
  assert.ok(!JSON.stringify(activity).includes("Waiting for vendor"), "activity keeps references, not content");
  console.log("Every overview, preview and publication is in the secretary activity, including refusals");
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
