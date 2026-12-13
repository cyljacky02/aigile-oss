# Private ChatGPT plugin via Secure MCP Tunnel

For self-hosted Node with `tunnel-client` 0.0.16 on the same machine. Use a disposable station and synthetic data. Aigile binds to loopback. The client polls OpenAI over outbound HTTPS and forwards MCP requests locally. **The tunnel does not publish the OAuth server or carry outgoing event callbacks.** For public MCP instead, leave `CHATGPT_TUNNEL_ID` unset and use [Server URL setup](chatgpt-private-plugin.md).

## 1. Confirm access before creating credentials

1. Confirm workspace policy, cost and approval with the operator. Do not assume a plan includes tunnel usage. In [Platform → Organization → Tunnels](https://platform.openai.com/settings/organization/tunnels) select the Platform organization associated with the **target ChatGPT workspace**, not the Aigile workspace. Creation requires Tunnels **Read + Manage**. Selection and operation require **Read + Use** plus ChatGPT permission for private plugins.
2. Create a tunnel, select only the intended ChatGPT workspace and verify its ID before submitting. Reopen the record to confirm the association and `tunnel_…` ID. If automatic verification fails, stop: ask the owner of the linked Platform organization or Support. Membership in a Business workspace and a separate Personal Platform organization are not sufficient. Aigile cannot verify or establish that relationship.
3. In the same organization create a short-lived **Restricted** project key (one day for a test), **Tunnels Read + Use only**. No Manage or model permissions. This key authenticates `tunnel-client`, not ChatGPT users or model requests. Store it directly in a secret manager that supplies `CONTROL_PLANE_API_KEY` only to the client processes. Never put the value in Aigile, its `.env`, a profile, command line, chat, screenshots or logs. Disable shell tracing, raw HTTP logging and payload capture. Redact proxy request URLs, authorization headers and bodies, including OAuth traffic.

## 2. Prepare the station

Start from a configured station with strong credentials, registration restricted and a trusted TLS proxy on the same host. Export these **non-secret** settings for the server and profile generator (replace the examples):

```sh
export HOST=127.0.0.1 PORT=3000 TRUST_PROXY=1
export APP_URL=https://auth.example.org
export CHATGPT_TUNNEL_ID=tunnel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
export CHATGPT_TUNNEL_HEALTH_PORT=18442
export CHATGPT_DIAGNOSTIC_CALLBACK=https://diagnostics.example.org/verify
npm start
```

- `APP_URL` must be a stable HTTPS origin. Have the proxy replace forwarded headers. Public access needs `GET /.well-known/oauth-authorization-server`, `POST /api/chatgpt/token` and `POST /api/chatgpt/revoke`. The user's browser needs the Aigile UI at the same origin, including `/chatgpt/authorize`, login, assets and `/api/chatgpt/consent`; allow that access over your internal network or VPN. Do not expose the whole site just to serve OAuth. Verify metadata from outside the network and verify the public proxy **denies** `/api/chatgpt/mcp`, `/api/mcp`, protected-resource metadata and tunnel health/admin routes. Keep both local ports private.
- Allow client egress to `api.openai.com:443` (`/v1/tunnel/*`). Allow Aigile HTTPS egress to its issuer and the diagnostic service. Supply an **operator-controlled dedicated HTTPS echo endpoint**, not a real subscription URL. It receives only `POST {"type":"verification","challenge":"<random UUID>"}` and must return HTTP 200 JSON `{"challenge":"<same UUID>"}` without redirection. No credentials or project data are sent. Omit the variable if unavailable; tracking will be marked not ready. This test does not establish reachability of every ChatGPT callback host.

## 3. Run the client

Install the [official client](https://github.com/openai/tunnel-client/releases/tag/v0.0.16) and verify the release checksum. Use the same server port and environment as above in a separate shell. The generated JSON is valid YAML; `--profile-file` requires the **`.yaml`** suffix. Keep the profile outside the checkout.

```sh
umask 077
runtime=$(mktemp -d)
node scripts/chatgpt-tunnel-profile.js > "$runtime/aigile.yaml"
# Supply CONTROL_PLANE_API_KEY through the client service's secret environment.
tunnel-client doctor --profile-file "$runtime/aigile.yaml" --harpoon.allow-plaintext-http --explain --json
# Only after doctor exits zero:
tunnel-client run --profile-file "$runtime/aigile.yaml" --harpoon.allow-plaintext-http
```

Plaintext is limited to the loopback MCP hop. The profile trusts the HTTPS issuer via `mcp.oauth_trusted_origins`, uses `env:CONTROL_PLANE_API_KEY` and keeps health on loopback. Do not enable forwarding for the issuer. A successful `doctor` or `/readyz` alone does not prove polling or tool execution.

## 4. Connect and verify

1. Follow [the private plugin procedure](chatgpt-private-plugin.md) with one change: in ChatGPT Web → Plugins → Add custom MCP server choose **Tunnel**, not Server URL. Use the Tunnel ID in My AI. Select OAuth and ChatGPT client metadata (CIMD). Check the issuer, callback `https://chatgpt.com/connector_platform_oauth_redirect` and **Resource** `https://tunnel-service.gateway.unified-0.internal.api.openai.org/v1/mcp/<tunnel_id>`. Stop on a local URL or different ID. The gateway resource is the OAuth audience, not a URL to publish or enter as Server URL.
2. Keep default scopes and set Base scopes `cards.read`, `cards.write` and `events.subscribe`, one per line, **before creation**. Missing Base scopes can require deleting and recreating the private plugin. Never share it. Authorize the selected agent and check its served projects in Aigile only; no grant is created by a network check.
3. In **My AI → external agent → Check tunnel connection** review all three results. Check again after a change; the timestamped station report expires after five minutes or a restart. A grant without a current check is unverified. Reconnect or disconnect remains available during an outage.
4. Ask for a project summary (`aigile_project_summary`) and compare its card numbers with Aigile and My AI's read time; on a station started with `AIGILE_CHATGPT_TEST_TOOLS=1` you may instead ask for `aigile_test_card` and check the `chatgpt.read` audit entry. Repeat after Reconnect, then Disconnect in Aigile and confirm the old token no longer works. Reauthorize after changing transport or tunnel ID; revoke the previous grant before switching. On an upgrade, back up data first and repeat these checks with an explicitly delegated project.

| Result | Interpretation and next step |
| --- | --- |
| No recent poll | Inspect the loopback client, key expiry, permissions, workspace association and firewall. Aigile checks `/health?details=true` for readiness and an OK control plane with a successful poll within 90 seconds. This is not proof of a tool call. |
| OAuth unavailable | Check the public certificate, issuer, metadata and proxy routes. Aigile verifies S256 discovery and expects `400 invalid_client` on an empty token POST. The probe runs from the station; also check the external path. A valid grant alone does not show a healthy connection. |
| Callback refused, missing or unreachable | Check the dedicated receiver, challenge echo and egress policy. Queries stay available; event tracking is not ready. Even a verified echo proves only network access, never subscription, delivery or dots execution. |

After testing, revoke the grant in My AI, remove the private plugin, stop the client, revoke the key and delete the test tunnel. Verify removal by reloading Platform. Remove the test profile. Revocation cannot recall previously shared data.

## Verification record

- `npm ci`, `npm run web:build`, `node scripts/chatgpt-tunnel-test.js` (OpenSSL required): local Node server, loopback client health stand-in and TLS fixtures. Passed gateway-only consent/exchange, single-card read, reconnect, disconnect, peer and workspace denial, missing polls, unavailable discovery, blocked token route, HTTP 403 callback and wrong echo. `web/e2e/chatgpt-tunnel.spec.ts` checks My AI with unreachable local services.
- Offline `tunnel-client doctor` 0.0.16 (macOS arm64, test key and local issuer): profile load, key reference, loopback MCP (GET 405), protected-resource metadata (200) and health listener passed. No OpenAI polling or real account used.
- Local client run, 2026-12-12 20:03 UTC: the same official binary with a synthetic key and `--control-plane.base-url` pointing to a temporary loopback TLS service made two poll requests (HTTP 204). Aigile read its real health listener and returned `tunnel: polling`, `oauth: reachable`, `callback: not_configured`, `eventTracking: not_ready`. No command was dispatched through OpenAI.
- **Real tunnel: not run: owner access pending.** The available Platform organization could not verify association with the Business workspace. The local checks are not a platform pass.
