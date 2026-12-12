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

## Card writes

The cards.write Base scope lets the secretary create cards, update its own cards and comment in the consented project. Base scopes cannot be edited after the plugin is created, so enter all three at creation; permissions are narrowed in Aigile, not by extra scopes. Tools: aigile_card_context (read), aigile_card_create, aigile_card_update (destructive) and aigile_card_comment. Each write needs the connected project, the current board or card version from aigile_card_context, a requestId and owner confirmation. Writes run as the external agent through the board API, so Observer, read-only, sharing and card ownership limits apply. Another member's card is not changed directly: aigile_card_update returns APPROVAL_REQUIRED with a reviewUrl. The owner approves or rejects that exact change and version in Aigile; then aigile_resume_approval applies it once as the secretary, unless the card or anyone's rights changed meanwhile. An identical retry replays the stored result. A stale version returns VERSION_CONFLICT with the latest state. Comments go to the project group; only members listed by the context tool can be mentioned. Every attempt appears in My AI activity. Check results on the Aigile board, not in the chat.

## Project progress summary

The read-only tool aigile_project_summary needs only `cards.read`. The OAuth scope set is fixed at `cards.read`, `cards.write` and `events.subscribe` because a plugin's scopes cannot be edited after creation; a new scope would force every plugin to be recreated. The consent page says that shareable cards, members, workflows and group messages of the selected project may be sent. The tool appears only while the external agent's delegation includes the summary action and the workspace and personal sharing settings allow the project.

Each call returns cards with owner, claimer, workflow step executors and approvers, members, group messages, coverage per stream, lastUpdatedAt, gaps and nextCursor. Card numbers and message IDs can be checked in Aigile. complete is false when a stream is not shared or not read in full; blockedCount is null unless this call read the whole card baseline. Pass nextCursor back to continue an unfinished read or to receive only later changes. A card change during a resumed read restarts the card baseline and sets restarted. Reading does not acknowledge messages or change cards. Each read is listed in the secretary activity as secretary.summary, with an unknown source because a tool call does not show whether a person or a background run asked. One call reads at most five pages of 100 cards and five pages of 100 messages; larger projects need several calls with nextCursor.

## Approval flow (optional)

With the cards.write scope and a secretary allowed to create cards, ChatGPT gets aigile_propose_card and aigile_resume_approval. A proposal only stores a preview of one unassigned card in the connected project and returns a reviewUrl. Open it while signed in to Aigile as the owner and choose Approve or Reject. ChatGPT's Allow prompt and any chat message are not approval. Then ask ChatGPT to resume the same id and version; the card is created once, by the secretary. Changing the title creates a new version that needs a new decision. A preview expires after 30 minutes. Downgrading the secretary or owner, disconnecting or reconnecting voids existing consent.

## Cross-project overview and sharing

aigile_cross_project_summary (needs `cards.read`) returns one section per project that the external agent's delegation includes with the summary action and that the workspace and personal sharing settings release: open and blocked counts, blocked cards with blockers, cards waiting on the owner and open cards, each with card numbers and lastUpdatedAt. Counts are null when a project was not read in full. Projects outside the delegation or the sharing policy are left out entirely, including their names and how many there are. The result goes only to the owner's own connection; nothing is posted.

With `cards.write`, aigile_cross_project_share_preview renders a message from Aigile's own card records for the chosen projects and one target: a project group or an exact card. It lists everyone who can read a new message in the target now and checks that each of them can see every chosen project. A project that someone cannot see, that is unknown or hidden, or whose cards are not shared is blocked with a reason, and only a fully publishable selection gets a previewId; remove the blocked projects and preview again. aigile_cross_project_share_publish repeats every check and compares the content with the preview. If membership, visibility, delegation or card content changed so that the preview no longer holds, nothing is sent. Otherwise the secretary posts the previewed text once; repeating the same preview returns the same message. The tools take no free text, so the owner's chat and other projects' content cannot be attached. The target must be a project where the secretary may comment and that the sharing settings release. Each overview, preview and publication is listed in the secretary activity as secretary.cross_project.summary, .preview or .publish, including refusals.

## Standing rules

Aigile, not ChatGPT, keeps the schedule. ChatGPT scheduled runs have no user identity and drift by minutes, so use Aigile rules for anything that must happen at a time. The owner describes a rule in words; ChatGPT calls aigile_rule_preview with structured fields. Missing or vague parts (time zone, time, days, condition) come back as questions for the owner instead of guesses. After the owner confirms the preview, aigile_rule_create saves it with the previewId; this needs the `cards.write` Base scope. Rules grant no permission: each run rechecks the delegation, the owner's project rights and sharing settings, and a revoked delegation suspends the rule until the owner resumes it. Owners view, edit, pause, resume and delete rules in My AI → Standing rules without the original chat; disconnecting ChatGPT does not stop them. Digests for the owner arrive in the Aigile inbox. Runs for the external agent wait in aigile_rule_runs and count as handled only after aigile_rule_run_complete; past the time limit they return to the owner and late results are refused. Rule runs do not yet send an MCP event to wake ChatGPT.

## Verification

Run node scripts/chatgpt-card-writes-test.js for writes, retries, conflicts, refusals, approvals and activity. Run node scripts/chatgpt-oauth-test.js for local discovery, PKCE, expiry, cancellation, token rotation, revocation and denial checks, and node scripts/secretary-approval-test.js for the approval flow. web/e2e/secretary-approval.spec.ts covers the Aigile approval page. The browser test web/e2e/chatgpt-oauth.spec.ts intercepts the external callback; it does not access ChatGPT.

On 2026-12-12 UTC, a separate live ChatGPT Web test on build 876855a used a private custom plugin and synthetic project. Lockdown mode was off. The server recorded consent at 19:44:19 for both scopes and a successful read at 19:45:34. The approved card and ChatGPT result were ZZA-1. At 19:45:51 the same MCP tool request using the human session instead of the OAuth grant returned HTTP 401 invalid_token with no number. Writes and background execution were not tested.

On 2026-12-12 UTC a live ChatGPT Web chat on build 81c80c4 (slot A, synthetic project, private plugin with all three Base scopes) created ZZF-3 as the external agent, turned a title change on another member's card into a pending plan, applied it once as the secretary at 21:32:50 after the owner approved it in Aigile, and posted one card comment that notified only the mentioned project member. The server held one row per write request and no duplicate card or message. Retries, conflicts, Observer and read-only refusals were verified locally, not live.
