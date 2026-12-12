# Private ChatGPT test connection

For an intranet Node deployment, use the [Secure MCP Tunnel runbook](chatgpt-secure-tunnel.md) instead of publishing an MCP URL. The public HTTPS instructions below require no tunnel.

Use a disposable station with synthetic data only. Configure APP_URL as its public HTTPS origin. On Node behind a trusted TLS terminator set TRUST_PROXY=1 and ensure the proxy replaces forwarded headers. No model key, shared service or plugin publication is needed.

1. In the same browser, sign in to Aigile. In an isolated project create an ordinary test card yourself and note its full number. In My AI create an external agent for that project. Expand its row for the server URL.
2. In ChatGPT Web open Plugins → Add → Add custom MCP server. Set Server URL to the displayed URL ending in /api/chatgpt/mcp. Choose OAuth. Check Advanced OAuth settings: CIMD, the exact resource (including the path), and callback https://chatgpt.com/connector_platform_oauth_redirect. Keep both default scopes. Enter these Base scopes, one per line, before creation:

   ~~~text
   cards.read
   cards.write
   events.subscribe
   ~~~

   Scopes cannot be edited after creation; include cards.write now if you may test writes or approvals later.

3. Keep the plugin private. Continue to Aigile, verify the human owner, workspace, external agent and project. Only enter the test number on Aigile's consent page. Authorizing replaces any previous grant for this agent. Disconnect stops future access but cannot recall data already shared. The optional [event test](chatgpt-test-events.md) uses a separate synthetic identifier and does not send card data.
4. In a new chat mention the plugin and ask it to call aigile_test_card once and return only the number. Do not supply the number in the prompt. Compare the result to the original card. Refresh My AI to check the read time; the workspace audit log should contain chatgpt.consent and chatgpt.read, not credentials.
5. Use ChatGPT plugin settings to refresh tools or reconnect. Use My AI → Disconnect to revoke at the server, even if the plugin is still installed. Access tokens last ten minutes; refresh rotates within a 30-day grant. A fresh Aigile database requires new consent.

## Project progress summary

The read-only tool aigile_project_summary needs only `cards.read`. The OAuth scope set is fixed at `cards.read`, `cards.write` and `events.subscribe` because a plugin's scopes cannot be edited after creation; a new scope would force every plugin to be recreated. The consent page says that shareable cards, members, workflows and group messages of the selected project may be sent. The tool appears only while the external agent's delegation includes the summary action and the workspace and personal sharing settings allow the project.

Each call returns cards with owner, claimer, workflow step executors and approvers, members, group messages, coverage per stream, lastUpdatedAt, gaps and nextCursor. Card numbers and message IDs can be checked in Aigile. complete is false when a stream is not shared or not read in full; blockedCount is null unless this call read the whole card baseline. Pass nextCursor back to continue an unfinished read or to receive only later changes. A card change during a resumed read restarts the card baseline and sets restarted. Reading does not acknowledge messages or change cards. Each read is listed in the secretary activity as secretary.summary, with an unknown source because a tool call does not show whether a person or a background run asked. One call reads at most five pages of 100 cards and five pages of 100 messages; larger projects need several calls with nextCursor.

## Approval flow (optional)

With the cards.write scope and a secretary allowed to create cards, ChatGPT gets aigile_propose_card and aigile_resume_approval. A proposal only stores a preview of one unassigned card in the connected project and returns a reviewUrl. Open it while signed in to Aigile as the owner and choose Approve or Reject. ChatGPT's Allow prompt and any chat message are not approval. Then ask ChatGPT to resume the same id and version; the card is created once, by the secretary. Changing the title creates a new version that needs a new decision. A preview expires after 30 minutes. Downgrading the secretary or owner, disconnecting or reconnecting voids existing consent.

## Workflows

aigile_workflow_read (needs `cards.read`) returns the connected project's workflows in the workflow engine's own vocabulary, with the roles and members steps can name. aigile_workflow_preview (needs `cards.write`) takes one new or revised flow: steps with an owner role or person, prerequisites, conditions before start, hand-ins, approvals and where a rejection returns. Settings a draft cannot express, such as reviews, judges, automation, notifications and decisions, are kept unchanged and listed as fixed. Aigile checks the draft with a dry-run save as the owner, so permission, validation and revision rules are the same as in the workflow editor. A draft cannot switch off the human approval of a protected step; that stays in Aigile.

The preview returns the same structured preview and plain text: each step's owner, prerequisites, hand-ins, approvals and return target, plus the diff against the current workflow (steps added, removed or changed, mode and new-engine changes) and the engine's warnings. Without the Manager delegation for the project, or when the owner is not an administrator or project lead there, the secretary only drafts and nothing can be applied. With it, the preview is an approval plan with a reviewUrl; the owner checks the step table in Aigile and approves or rejects. aigile_resume_approval then saves it once as the owner through the workflow engine and turns on the new engine if needed. A revised draft needs the current version. If anyone saved the workflow after the preview, or the delegation, the owner's role or sharing changed, the approval is void and the newer workflow stays. Cards keep the workflow revision they started with. The plan, the dry run and the result are released only while the sharing settings include workflows. Activity entries are secretary.workflow.read, secretary.workflow.draft and secretary.workflow.apply with the revision before and after.

## Cross-project overview and sharing

aigile_cross_project_summary (needs `cards.read`) returns one section per project that the external agent's delegation includes with the summary action and that the workspace and personal sharing settings release: open and blocked counts, blocked cards with blockers, cards waiting on the owner and open cards, each with card numbers and lastUpdatedAt. Counts are null when a project was not read in full. Projects outside the delegation or the sharing policy are left out entirely, including their names and how many there are. The result goes only to the owner's own connection; nothing is posted.

With `cards.write`, aigile_cross_project_share_preview renders a message from Aigile's own card records for the chosen projects and one target: a project group or an exact card. It lists everyone who can read a new message in the target now and checks that each of them can see every chosen project. A project that someone cannot see, that is unknown or hidden, or whose cards are not shared is blocked with a reason, and only a fully publishable selection gets a previewId; remove the blocked projects and preview again. aigile_cross_project_share_publish repeats every check and compares the content with the preview. If membership, visibility, delegation or card content changed so that the preview no longer holds, nothing is sent. Otherwise the secretary posts the previewed text once; repeating the same preview returns the same message. The tools take no free text, so the owner's chat and other projects' content cannot be attached. The target must be a project where the secretary may comment and that the sharing settings release. Each overview, preview and publication is listed in the secretary activity as secretary.cross_project.summary, .preview or .publish, including refusals.

## Verification

Run node scripts/chatgpt-oauth-test.js for local discovery, PKCE, expiry, cancellation, token rotation, revocation and denial checks, and node scripts/secretary-approval-test.js for the approval flow. web/e2e/secretary-approval.spec.ts covers the Aigile approval page. The browser test web/e2e/chatgpt-oauth.spec.ts intercepts the external callback; it does not access ChatGPT.

On 2026-12-12 UTC, a separate live ChatGPT Web test on build 876855a used a private custom plugin and synthetic project. Lockdown mode was off. The server recorded consent at 19:44:19 for both scopes and a successful read at 19:45:34. The approved card and ChatGPT result were ZZA-1. At 19:45:51 the same MCP tool request using the human session instead of the OAuth grant returned HTTP 401 invalid_token with no number. Writes and background execution were not tested.
