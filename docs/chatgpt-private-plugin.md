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

3. Keep the plugin private. Continue to Aigile, verify the human owner, workspace, external agent and project. Only enter the test number on Aigile's consent page. Authorizing replaces any previous grant for this agent. Disconnect stops future access but cannot recall data already shared. The optional [event test](chatgpt-test-events.md) uses a separate synthetic identifier and does not send card data.
4. In a new chat mention the plugin and ask it to call aigile_test_card once and return only the number. Do not supply the number in the prompt. Compare the result to the original card. Refresh My AI to check the read time; the workspace audit log should contain chatgpt.consent and chatgpt.read, not credentials.
5. Use ChatGPT plugin settings to refresh tools or reconnect. Use My AI → Disconnect to revoke at the server, even if the plugin is still installed. Access tokens last ten minutes; refresh rotates within a 30-day grant. A fresh Aigile database requires new consent.

## Card writes

The cards.write Base scope lets the secretary create cards, update its own cards and comment in the consented project. Base scopes cannot be edited after the plugin is created, so enter all three at creation; permissions are narrowed in Aigile, not by extra scopes. Tools: aigile_card_context (read), aigile_card_create, aigile_card_update (destructive) and aigile_card_comment. Each write needs the connected project, the current board or card version from aigile_card_context, a requestId and owner confirmation. Writes run as the external agent through the board API, so Observer, read-only, sharing and card ownership limits apply. Another member's card returns APPROVAL_REQUIRED until verified approval exists; nothing changes. An identical retry replays the stored result. A stale version returns VERSION_CONFLICT with the latest state. Comments go to the project group; only members listed by the context tool can be mentioned. Every attempt appears in My AI activity. Check results on the Aigile board, not in the chat.

## Verification

Run node scripts/chatgpt-card-writes-test.js for writes, retries, conflicts, refusals and activity. Run node scripts/chatgpt-oauth-test.js for local discovery, PKCE, expiry, cancellation, token rotation, revocation and denial checks. The browser test web/e2e/chatgpt-oauth.spec.ts intercepts the external callback; it does not access ChatGPT.

On 2026-12-12 UTC, a separate live ChatGPT Web test on build 876855a used a private custom plugin and synthetic project. Lockdown mode was off. The server recorded consent at 19:44:19 for both scopes and a successful read at 19:45:34. The approved card and ChatGPT result were ZZA-1. At 19:45:51 the same MCP tool request using the human session instead of the OAuth grant returned HTTP 401 invalid_token with no number. Writes and background execution were not tested.
