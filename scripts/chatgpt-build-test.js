// One request builds a whole project through a ChatGPT secretary: the project and
// its board, AI members, a workflow and the first cards, dispatched or not. The
// preview classifies every item as executable, needing another approval or not
// executable, with dependencies and costs; a revision voids the earlier version;
// the owner's one decision in Aigile runs only the approved, independent items with
// current rights; and resends, interruptions, rights changes and later rounds
// continue the same build without creating anything twice.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/core.js";
import { dbStorage } from "../src/storage-db.js";
import { openTestDb } from "./test-db.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aigile-build-"));
const db = await openTestDb(path.join(dir, "switch.db"));
const issuer = "https://aigile.example";
const resource = issuer + "/api/chatgpt/mcp";
const app = createApp({ db, storage: dbStorage(db), docText: "", config: { openJoin: "1", appUrl: issuer, rateLimitPerMin: "100000", teamCacheMs: "0" } });
async function call(url, token, body, method = body ? "POST" : "GET") {
  const res = await app(new Request(new URL(url, issuer), {
    method, headers: token ? { Authorization: "Bearer " + token, "Content-Type": "application/json" } : {},
    body: body instanceof URLSearchParams ? body : body === undefined ? undefined : JSON.stringify(body),
  }), issuer);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, text };
}
async function ok(...args) {
  const res = await call(...args);
  assert.ok(res.status < 300, `${args[0]} ${res.status} ${res.text}`);
  return res.body;
}
const realNow = Date.now;

try {
  const join = async name => ok("/api/join", null, { name, role: "PG" });
  const admin = await join("Admin");
  const owner = await join("Owner");
  const project = "預設專案";
  const ownerId = owner.participant.participantId;
  await ok(`/api/participants/${ownerId}/projects`, admin.token, { projects: [project] }, "PUT");
  const ai = await ok("/api/my-ais", owner.token, { name: "Builder", runtime: "external", projects: [project] });
  const sample = await ok("/api/cards", owner.token, { project, title: "Anchor", requestId: "anchor" });
  const client_id = "https://chatgpt.com/oauth/client.json";
  const redirect_uri = "https://chatgpt.com/connector_platform_oauth_redirect";
  let token;
  async function connect(scope = "cards.read cards.write") {
    const query = new URLSearchParams({ resource, client_id, redirect_uri, response_type: "code", state: "opaque",
      code_challenge_method: "S256", code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", scope });
    const { redirect } = await ok("/api/chatgpt/consent", owner.token, {
      query: query.toString(), aiId: ai.participantId, project, cardId: sample.cardId, decision: "allow" });
    const tokens = await ok("/api/chatgpt/token", null, new URLSearchParams({ grant_type: "authorization_code", client_id,
      redirect_uri, resource, code: new URL(redirect).searchParams.get("code"), code_verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk" }));
    token = tokens.access_token;
  }
  const rpc = async (method, params) => ok(resource, token, { jsonrpc: "2.0", id: 1, method, params });
  const tool = async (name, args) => {
    const out = await rpc("tools/call", { name, arguments: args });
    return out.error ? out : out.result.structuredContent;
  };
  const textOf = async (name, args) => (await rpc("tools/call", { name, arguments: args })).result.content[0].text;
  const build = (requestId, plan, extra = {}) => tool("aigile_build_project", { requestId, ...plan, ...extra });
  const resume = p => tool("aigile_resume_approval", { id: p.id, version: p.version });
  const decide = (p, decision, who = owner) => call(`/api/secretary/approvals/${p.id}`, who.token, { decision, version: p.version });
  const delegated = async () => (await ok(`/api/my-ais/${ai.participantId}/secretary`, owner.token)).projects;
  const secretary = async (scope, projects) => ok(`/api/my-ais/${ai.participantId}/secretary`, owner.token,
    { ...(typeof scope === "string" ? { preset: scope } : scope), projects: projects ?? await delegated() }, "PUT");
  const policy = createProjects => ok("/api/workspace/settings", admin.token, { createProjects }, "PUT");
  const projectsNamed = async name => ((await ok("/api/projects", owner.token)).items ?? []).filter(p => p.name === name);
  const myAis = async () => (await ok("/api/my-ais", owner.token)).items;
  const cardsIn = async id => (await ok(`/api/cards?project=${encodeURIComponent(id)}&limit=200`, owner.token)).items;
  const byKey = (items, key) => items.find(i => i.key === key);
  const history = async () => (await ok(`/api/my-ais/${ai.participantId}/secretary/activity?limit=100`, owner.token)).items;

  await connect("cards.read");
  assert.ok(!(await rpc("tools/list")).result.tools.some(t => t.name === "aigile_build_project"), "reads only: no build tool");
  await connect();
  const listed = (await rpc("tools/list")).result.tools.find(t => t.name === "aigile_build_project");
  assert.ok(listed, "a write connection offers the build tool");
  assert.equal(listed.annotations.readOnlyHint, false);
  assert.deepEqual(listed._meta.securitySchemes[0].scopes, ["cards.read", "cards.write"], "no new OAuth scope");
  console.log("The build tool exists only for a connection that granted writes");

  // ---- The e-commerce example: one request, every part of the project ----
  const columns = [
    { name: "待辦", category: "待處理" }, { name: "開發中", category: "進行中" },
    { name: "等 QA", category: "進行中" }, { name: "完成", category: "已完成" },
  ];
  const shop = {
    project: { name: "網路商店", goal: "三個月內上線網路商店", columns, includeInDelegation: true },
    members: [
      { name: "ShopDev", roleKey: "PG", duties: "開發商品頁、購物車與結帳", handoff: "完成後交給 ShopQA 驗收", alsoRequested: ["billing", "launch"] },
      { name: "ShopQA", roleKey: "QA", duties: "驗收購物與結帳流程" },
    ],
    workflow: { id: "delivery", name: "交付流程", steps: [
      { id: "dev", name: "開發", action: "develop", assignee: { kind: "member", id: "ShopDev" }, dependsOn: [],
        conditions: { pass: [{ id: "c1", type: "check", items: [{ key: "tests", label: "測試結果" }] }] } },
      { id: "qa", name: "QA 驗收", action: "custom", assignee: { kind: "member", id: "ShopQA" }, dependsOn: ["dev"],
        conditions: { pass: [{ id: "a1", type: "approve", who: [{ kind: "owner" }], back: { to: "dev", max: 2 } }] } },
    ] },
    cards: [
      { key: "catalog", title: "商品目錄頁", criteria: "可瀏覽與搜尋商品", assignee: { kind: "member", id: "ShopDev" } },
      { key: "backlog", title: "整理上線需求清單" },
    ],
    alsoRequested: ["resources"],
  };

  // The default Assistant delegation cannot build projects: nothing is planned or created.
  const refused = await build("shop", shop);
  assert.equal(refused.state, "not_executable", JSON.stringify(refused));
  assert.equal(refused.id, undefined, "no approval is requested");
  assert.deepEqual(byKey(refused.change.items, "project").reasons.map(r => r.code), ["PROJECT_NOT_ALLOWED"]);
  assert.ok(refused.change.items.filter(i => i.kind !== "authorization").every(i => i.state === "not_executable"), "dependents are ruled out too");
  assert.ok(byKey(refused.change.items, "member:ShopDev").reasons.some(r => r.code === "DEPENDS_ON" && r.item === "project"));
  await secretary("Manager");
  await policy("members");

  const first = await build("shop", shop);
  assert.equal(first.state, "pending", JSON.stringify(first));
  assert.equal(first.action, "project.build");
  assert.ok(first.reviewUrl.startsWith(issuer + "/secretary/approval?"));
  const items = first.change.items;
  assert.deepEqual(items.map(i => [i.key, i.kind, i.state]), [
    ["project", "project", "executable"],
    ["member:ShopDev", "member", "executable"],
    ["authorization:ShopDev:billing", "authorization", "needs_approval"],
    ["authorization:ShopDev:launch", "authorization", "needs_approval"],
    ["member:ShopQA", "member", "executable"],
    ["authorization:build:resources", "authorization", "needs_approval"],
    ["workflow", "workflow", "executable"],
    ["card:catalog", "dispatch", "executable"],
    ["card:backlog", "card", "executable"],
  ]);
  assert.deepEqual(first.change.summary, { executable: 6, needsApproval: 3, notExecutable: 0, done: 0 });
  assert.deepEqual(first.change.costs, { tokens: 0, launches: 0, paidResources: 0, separateDecisions: 3 });
  const p0 = byKey(items, "project").change;
  assert.deepEqual([p0.mode, p0.name, p0.delegation, p0.columns.map(c => c.name)], ["create", "網路商店", "included", ["待辦", "開發中", "等 QA", "完成"]]);
  assert.deepEqual(byKey(items, "member:ShopDev").dependsOn, ["project"]);
  assert.equal(byKey(items, "member:ShopDev").change.role, "程式開發");
  assert.deepEqual(byKey(items, "workflow").dependsOn, ["project", "member:ShopDev", "member:ShopQA"]);
  const steps = byKey(items, "workflow").change.preview.steps;
  assert.deepEqual(steps.map(s => [s.id, s.owner.name]), [["dev", "ShopDev"], ["qa", "ShopQA"]], "the workflow names the planned members");
  assert.deepEqual(steps[1].approvals[0].by.map(w => w.name), ["Owner"]);
  assert.deepEqual(byKey(items, "card:catalog").dependsOn, ["project", "workflow", "member:ShopDev"]);
  assert.deepEqual(byKey(items, "authorization:ShopDev:billing").dependsOn, ["member:ShopDev"]);
  const text = await textOf("aigile_build_project", { requestId: "shop", ...shop });
  for (const part of ["網路商店", "可執行 6 項", "待另外核准 3 項", "AI 成員「ShopDev」", "費用，本次不會執行", "交付流程", "派工「商品目錄頁」 給 ShopDev",
    "依賴：專案與看板「網路商店」", "不發 Token、不啟動、不使用付費資源"]) assert.ok(text.includes(part), part + "\n" + text);
  assert.deepEqual(await build("shop", shop), first, "a resent preview is the same plan");
  assert.deepEqual(await projectsNamed("網路商店"), [], "a preview creates nothing");
  assert.ok(!(await myAis()).some(a => a.name === "ShopDev"));
  console.log("The preview lists project, board, members, workflow, cards and dispatch with dependencies, separate authorizations and costs");

  // ---- Revise one item: the earlier version can no longer be confirmed ----
  const revisedShop = { ...shop, cards: shop.cards.map(c => (c.key === "backlog" ? { ...c, title: "整理上線需求與驗收清單" } : c)) };
  const stale = await build("shop", revisedShop);
  assert.equal(stale.error, "APPROVAL_CHANGED", "a revision needs the current version");
  assert.equal(stale.current.version, 1);
  const second = await build("shop", revisedShop, { version: 1 });
  assert.equal(second.state, "pending");
  assert.equal(second.version, 2);
  assert.equal(second.id, first.id, "the same plan, a new version");
  assert.equal(byKey(second.change.items, "card:backlog").change.title, "整理上線需求與驗收清單");
  assert.equal((await decide(first, "approve")).status, 409, "the old version cannot be approved");
  assert.equal((await decide(second, "approve", admin)).status, 404, "an administrator is not the owner");
  const shown = await ok(`/api/secretary/approvals/${second.id}`, owner.token);
  assert.deepEqual(shown.change, second.change, "the owner reviews the same plan in Aigile");
  assert.equal((await resume(second)).state, "pending", "nothing runs before the owner decides");
  assert.equal((await decide(second, "approve")).status, 200);
  console.log("Changing one item re-previews and voids the earlier confirmation");

  const done = await resume(second);
  assert.equal(done.state, "completed", JSON.stringify(done));
  const r = done.result;
  assert.deepEqual(r.items.map(i => [i.key, i.result]), [
    ["project", "created"], ["member:ShopDev", "created"], ["authorization:ShopDev:billing", "skipped"],
    ["authorization:ShopDev:launch", "skipped"], ["member:ShopQA", "created"], ["authorization:build:resources", "skipped"],
    ["workflow", "created"], ["card:catalog", "created"], ["card:backlog", "created"],
  ]);
  assert.equal(r.remaining, 0);
  const shopId = r.projectId;
  assert.equal((await projectsNamed("網路商店")).length, 1);
  assert.deepEqual((await ok(`/api/projects/${shopId}/statuses`, owner.token)).items.map(c => [c.name, c.category]),
    columns.map(c => [c.name, c.category]), "the board has the previewed columns");
  assert.ok((await delegated()).includes(shopId), "the new project joined the delegation as chosen");
  const members = (await myAis()).filter(a => ["ShopDev", "ShopQA"].includes(a.name));
  assert.equal(members.length, 2);
  for (const m of members) {
    assert.deepEqual(m.projects, [shopId]);
    assert.equal(m.awaitingSetup, true, "no credential was issued");
    assert.equal(m.token, undefined);
  }
  const dev = members.find(m => m.name === "ShopDev"), qa = members.find(m => m.name === "ShopQA");
  const flow = (await ok(`/api/projects/${shopId}/workflow`, owner.token));
  assert.equal(flow.flowV2, true, "the new workflow engine is on");
  const delivery = flow.flows.find(f => f.id === "delivery");
  assert.deepEqual(delivery.steps.map(s => [s.id, s.assignee]), [["dev", { kind: "person", id: dev.participantId }], ["qa", { kind: "person", id: qa.participantId }]]);
  const cards = await cardsIn(shopId);
  const card = title => cards.find(c => c.title === title);
  const ownerOf = c => c.owner?.participantId ?? null;
  assert.equal(cards.length, 2);
  assert.equal(ownerOf(card("商品目錄頁")), dev.participantId, "dispatched to the planned member");
  assert.equal(ownerOf(card("整理上線需求與驗收清單")), dev.participantId, "unassigned work follows the workflow's first step");
  assert.equal(r.items.find(i => i.key === "card:catalog").ref.cardId, card("商品目錄頁").cardId);
  const approvalView = await ok(`/api/secretary/approvals/${second.id}`, owner.token);
  assert.deepEqual(approvalView.result.items.map(i => i.result), r.items.map(i => i.result), "every result can be read back in Aigile");
  console.log("After one confirmation Aigile shows the project, board, members, workflow and cards exactly as previewed");

  // ---- Resends, a resumed interruption and concurrent resumes never build twice ----
  assert.deepEqual(await resume(second), done, "a resent resume returns the same result");
  const again = await build("shop", revisedShop);
  assert.equal(again.state, "nothing_to_confirm", JSON.stringify(again));
  assert.ok(again.change.items.filter(i => i.kind !== "authorization").every(i => i.state === "done"), "everything is reported as already built");
  await db.run("UPDATE secretary_approvals SET state = 'executing', receipt = NULL, updated_at = ? WHERE id = ?",
    new Date(realNow() - 120_000).toISOString(), second.id);
  const recovered = await resume(second);
  assert.equal(recovered.state, "completed", JSON.stringify(recovered));
  assert.ok(recovered.result.items.filter(i => i.kind !== "authorization").every(i => i.result === "existing"), "the resumed run finds everything");
  assert.equal(recovered.result.projectId, shopId);
  assert.equal((await projectsNamed("網路商店")).length, 1);
  assert.equal((await myAis()).filter(a => ["ShopDev", "ShopQA"].includes(a.name)).length, 2);
  assert.equal((await cardsIn(shopId)).length, 2);
  console.log("Resends and a resumed interruption never create a second project, member, workflow or card");

  // ---- Mixed rights: only the independent, allowed items run ----
  await secretary({ preset: "Custom", actions: ["read", "summary", "monitor", "card.create", "dispatch.plan", "project.plan", "workflow.plan"] });
  const mixed = {
    project: { name: "行銷活動", columns, includeInDelegation: true },
    members: [{ name: "AdAI", roleKey: "PM", duties: "排程廣告投放" }],
    cards: [
      { key: "ads", title: "投放首波廣告", assignee: { kind: "member", id: "AdAI" } },
      { key: "brief", title: "確認活動預算", assignee: { kind: "owner" } },
      { key: "assets", title: "準備素材清單" },
    ],
  };
  const mp = await build("mixed", mixed);
  assert.equal(mp.state, "pending", JSON.stringify(mp));
  const mi = mp.change.items;
  assert.deepEqual(byKey(mi, "member:AdAI").reasons, [{ code: "SECRETARY_NOT_ALLOWED", action: "team.plan" }]);
  assert.equal(byKey(mi, "member:AdAI").state, "not_executable");
  assert.equal(byKey(mi, "card:ads").state, "not_executable");
  assert.deepEqual(byKey(mi, "card:ads").reasons, [{ code: "DEPENDS_ON", item: "member:AdAI" }]);
  assert.deepEqual(["project", "card:brief", "card:assets"].map(k => byKey(mi, k).state), ["executable", "executable", "executable"]);
  assert.equal((await decide(mp, "approve")).status, 200);
  const mixedDone = await resume(mp);
  assert.deepEqual(mixedDone.result.items.map(i => [i.key, i.result]),
    [["project", "created"], ["member:AdAI", "skipped"], ["card:ads", "skipped"], ["card:brief", "created"], ["card:assets", "created"]]);
  assert.ok(!(await myAis()).some(a => a.name === "AdAI"), "the member the secretary may not create does not exist");
  assert.deepEqual((await cardsIn(mixedDone.result.projectId)).map(c => c.title).sort(), ["準備素材清單", "確認活動預算"],
    "no work was dispatched to a member that was never created");
  console.log("With mixed rights only the allowed independent items run; dependents of refused items do not");

  // ---- A rights change after approval: recheck at run time, block dependents, keep the rest ----
  await secretary("Manager");
  const late = {
    project: { name: "會員系統", columns, includeInDelegation: true },
    members: [{ name: "MemberDev", roleKey: "PG", duties: "開發會員註冊" }],
    cards: [{ key: "signup", title: "會員註冊頁", assignee: { kind: "member", id: "MemberDev" } }, { key: "terms", title: "撰寫會員條款" }],
  };
  const lp = await build("late", late);
  assert.equal(lp.change.summary.executable, 4);
  assert.equal((await decide(lp, "approve")).status, 200);
  await secretary({ preset: "Custom", actions: ["read", "summary", "monitor", "card.create", "dispatch.plan", "project.plan"] });
  const lateDone = await resume(lp);
  assert.equal(lateDone.state, "completed", JSON.stringify(lateDone));
  assert.deepEqual(lateDone.result.items.map(i => [i.key, i.result]),
    [["project", "created"], ["member:MemberDev", "refused"], ["card:signup", "blocked"], ["card:terms", "created"]]);
  assert.equal(byKey(lateDone.result.items, "card:signup").item, "member:MemberDev");
  assert.ok(!(await myAis()).some(a => a.name === "MemberDev"));
  // Restoring the right does not revive the old consent; the owner confirms the rest as a new round.
  await secretary("Manager");
  const rest = await build("late", late);
  assert.equal(rest.state, "pending", JSON.stringify(rest));
  assert.notEqual(rest.id, lp.id, "a new round");
  assert.equal(rest.change.round, 2);
  assert.deepEqual(rest.change.items.map(i => [i.key, i.state]),
    [["project", "done"], ["member:MemberDev", "executable"], ["card:signup", "executable"], ["card:terms", "done"]]);
  assert.equal((await decide(rest, "approve")).status, 200);
  const restDone = await resume(rest);
  assert.deepEqual(restDone.result.items.map(i => [i.key, i.result]),
    [["project", "existing"], ["member:MemberDev", "created"], ["card:signup", "created"], ["card:terms", "existing"]]);
  const lateId = lateDone.result.projectId;
  assert.equal(restDone.result.projectId, lateId);
  assert.equal((await projectsNamed("會員系統")).length, 1);
  assert.deepEqual((await cardsIn(lateId)).map(c => c.title).sort(), ["撰寫會員條款", "會員註冊頁"]);
  console.log("A rights change stops only the affected items; a later round continues without rebuilding");

  // ---- Required individual approvals are not replaced: a workspace admin still reviews the project ----
  await policy("approval");
  const reviewed = { project: { name: "客服中心", columns, includeInDelegation: true },
    members: [{ name: "HelpAI", roleKey: "PM", duties: "整理客服問題" }], cards: [{ key: "faq", title: "整理常見問題" }] };
  const rp = await build("reviewed", reviewed);
  assert.equal(rp.state, "pending", JSON.stringify(rp));
  assert.equal(byKey(rp.change.items, "project").change.mode, "request");
  assert.deepEqual(byKey(rp.change.items, "project").reasons, [{ code: "ADMIN_REVIEW" }]);
  for (const k of ["member:HelpAI", "card:faq"]) {
    assert.equal(byKey(rp.change.items, k).state, "needs_approval", k);
    assert.deepEqual(byKey(rp.change.items, k).reasons.map(x => x.code), ["ADMIN_REVIEW", "PROJECT_NOT_DELEGATED"]);
  }
  assert.equal((await decide(rp, "approve")).status, 200);
  const filed = await resume(rp);
  assert.deepEqual(filed.result.items.map(i => [i.key, i.result]), [["project", "requested"], ["member:HelpAI", "skipped"], ["card:faq", "skipped"]]);
  assert.deepEqual(await projectsNamed("客服中心"), [], "the owner's confirmation does not replace the admin's review");
  const waitingNow = await build("reviewed", reviewed);
  assert.equal(waitingNow.state, "nothing_to_confirm", JSON.stringify(waitingNow));
  assert.equal(byKey(waitingNow.change.items, "project").state, "needs_approval");
  const requestId = filed.result.items[0].ref.creationRequestId;
  const approvedRequest = await ok(`/api/project-creation-requests/${requestId}/approve`, admin.token, {});
  const helpId = approvedRequest.projectId;
  // The new project is outside the delegation until the owner adds it.
  const outside = await build("reviewed", reviewed);
  assert.equal(outside.state, "nothing_to_confirm");
  assert.deepEqual(byKey(outside.change.items, "member:HelpAI").reasons, [{ code: "SECRETARY_NOT_ALLOWED", action: "team.plan" }]);
  await secretary("Manager", [...await delegated(), helpId]);
  const resumedBuild = await build("reviewed", reviewed);
  assert.equal(resumedBuild.state, "pending", JSON.stringify(resumedBuild));
  assert.deepEqual(resumedBuild.change.items.map(i => [i.key, i.state]), [["project", "done"], ["member:HelpAI", "executable"], ["card:faq", "executable"]]);
  assert.equal((await decide(resumedBuild, "approve")).status, 200);
  assert.deepEqual((await resume(resumedBuild)).result.items.map(i => i.result), ["existing", "created", "created"]);
  assert.equal((await projectsNamed("客服中心")).length, 1);
  await policy("members");
  console.log("A workspace admin's review stays required; the build continues from where it stopped once it is approved");

  // ---- Reconnecting voids pending consent; the re-preview continues the same build ----
  const reconnect = { project: { name: "物流追蹤", columns, includeInDelegation: true }, cards: [{ key: "track", title: "串接物流狀態" }] };
  const before = await build("reconnect", reconnect);
  assert.equal((await decide(before, "approve")).status, 200);
  await connect();
  assert.equal((await resume(before)).error, "APPROVAL_CHANGED", "a new connection cannot use the old consent");
  const after = await build("reconnect", reconnect);
  assert.equal(after.id, before.id);
  assert.equal(after.version, 2);
  assert.equal((await decide(after, "approve")).status, 200);
  assert.equal((await resume(after)).state, "completed");
  assert.equal((await projectsNamed("物流追蹤")).length, 1);
  console.log("After a reconnect the same build is confirmed again and created once");

  // ---- Workflow sharing and invalid plans ----
  const sharing = categories => ok(`/api/my-ais/${ai.participantId}/external-sharing`, owner.token, { categories }, "PUT");
  await sharing(["projects", "cards"]);
  const unshared = await build("unshared", { project: { name: "內部工具", columns, includeInDelegation: true },
    workflow: { id: "w", name: "簡單流程", steps: [{ id: "s", name: "處理", assignee: { kind: "owner" }, dependsOn: [] }] },
    cards: [{ key: "x", title: "盤點工具" }] });
  assert.deepEqual(byKey(unshared.change.items, "workflow").reasons, [{ code: "WORKFLOW_NOT_SHARED" }]);
  assert.equal(byKey(unshared.change.items, "workflow").change.preview, undefined, "no workflow detail leaves Aigile");
  assert.deepEqual(byKey(unshared.change.items, "card:x").reasons, [{ code: "DEPENDS_ON", item: "workflow" }]);
  await sharing(["cards"]);
  assert.equal((await build("unshared", { project: { name: "內部工具", columns, includeInDelegation: true } })).error, "ACCESS_DENIED",
    "no plan leaves Aigile when projects are not shared");
  await sharing(["projects", "cards", "workflows"]);
  const broken = await build("broken", { project: { name: "壞計畫", columns: [{ name: "只有一欄", category: "待處理" }], includeInDelegation: true },
    workflow: { id: "w", name: "流程", steps: [{ id: "s", name: "處理", assignee: { kind: "member", id: "Nobody" }, dependsOn: [] }] },
    cards: [{ key: "y", title: "某工作", assignee: { kind: "member", id: "Nobody" } }] });
  assert.equal(broken.state, "not_executable");
  assert.ok(byKey(broken.change.items, "project").reasons.every(x => x.code === "PLAN_INVALID"));
  assert.ok(byKey(broken.change.items, "workflow").reasons.some(x => x.code === "UNKNOWN_MEMBER" && x.name === "Nobody"));
  assert.ok(byKey(broken.change.items, "card:y").reasons.some(x => x.code === "UNKNOWN_MEMBER"));
  // A workflow that takes new work hands it to its first step; a dispatch to someone else is refused up front.
  const clash = await build("clash", { project: { name: "設計稿", columns, includeInDelegation: true },
    members: [{ name: "DrawAI", roleKey: "UX", duties: "畫設計稿" }],
    workflow: { id: "w", name: "審稿", steps: [{ id: "s", name: "審稿", assignee: { kind: "owner" }, dependsOn: [] }] },
    cards: [{ key: "draw", title: "首頁設計稿", assignee: { kind: "member", id: "DrawAI" } }, { key: "mine", title: "定稿", assignee: { kind: "owner" } }] });
  assert.deepEqual(byKey(clash.change.items, "card:draw").reasons, [{ code: "WORKFLOW_ASSIGNS", to: ["Owner"] }]);
  assert.equal(byKey(clash.change.items, "card:mine").state, "executable");
  const byRole = await build("clash", { project: { name: "設計稿", columns, includeInDelegation: true },
    members: [{ name: "DrawAI", roleKey: "UX", duties: "畫設計稿" }],
    workflow: { id: "w", name: "審稿", steps: [{ id: "s", name: "審稿", assignee: { kind: "role", id: "UX" }, dependsOn: [] }] },
    cards: [{ key: "draw", title: "首頁設計稿", assignee: { kind: "member", id: "DrawAI" } }, { key: "mine", title: "定稿", assignee: { kind: "owner" } }] },
  { version: clash.version });
  assert.equal(byKey(byRole.change.items, "card:draw").state, "executable", "a member holding the first step's role keeps the card");
  assert.equal(byKey(byRole.change.items, "card:mine").reasons[0].code, "WORKFLOW_ASSIGNS");
  assert.equal((await tool("aigile_build_project", { requestId: "bad", project: { name: "x", columns, includeInDelegation: true, approved: true } })).error.code, -32602);
  assert.equal((await tool("aigile_build_project", { requestId: "dup", project: { name: "x", columns, includeInDelegation: true },
    cards: [{ key: "a", title: "1" }, { key: "a", title: "2" }] })).error.code, -32602, "card keys are unique");
  console.log("Sharing limits, unknown members and invalid parts are explained before anything runs");

  // ---- Audit: every item, refusal and failure is traceable in Aigile ----
  const log = await history();
  const runs = log.filter(e => e.approvalId === second.id);
  assert.ok(runs.some(e => e.action === "secretary.build.project" && e.after?.projectId === shopId));
  assert.ok(runs.some(e => e.action === "secretary.build.team" && e.after?.memberIds?.length === 2));
  assert.ok(runs.some(e => e.action === "secretary.build.workflow" && e.after?.revision));
  assert.equal(runs.filter(e => e.action === "secretary.build.dispatch" && e.result === "allowed").length, 1);
  assert.equal(runs.filter(e => e.action === "secretary.build.card" && e.result === "allowed").length, 1);
  assert.ok(log.some(e => e.approvalId === lp.id && e.action === "secretary.build.team" && e.result === "refused"));
  assert.ok(log.some(e => e.action === "secretary.build.preview" && e.result === "refused"), "a build with nothing allowed is a refusal");
  assert.ok(log.some(e => e.action === "secretary.build.preview" && e.result === "duplicate"), "a resend after the build ran is a duplicate");
  assert.ok(!JSON.stringify(log).includes("商品目錄頁"), "history keeps references, not plan content");
  console.log("Each built, refused and failed item is recorded with its approval");
} finally {
  Date.now = realNow;
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
