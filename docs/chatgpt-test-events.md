# Private ChatGPT wake-up test

This one-shot diagnostic is not project monitoring. The test event aigile.test, its tool aigile_test_pending, the test card tool aigile_test_card and `POST /api/chatgpt/test-events/:id` exist only on a station started with `AIGILE_CHATGPT_TEST_TOOLS=1` (on Workers, the same variable in the environment); normal connections never list them. A grant may still carry a test card when the consent request includes `cardId` of the owner's own card in the chosen project; that card is checked on every call. Aigile does not start a cloud agent or call a model API. Use only synthetic data. Work and dots use shared usage; stop on a limit or verification prompt. No extra credits are required or authorized by this test.

## Reproduce

1. Use [the private plugin](chatgpt-private-plugin.md) on a Node station started with `AIGILE_CHATGPT_TEST_TOOLS=1` and outbound HTTPS to connectors.api.openai.com. The Node adapter checks DNS addresses at connect time; deployments without that adapter cannot verify callbacks. The OAuth grant must have both cards.read and events.subscribe. In My AI, check the external agent has monitor and read for the authorized test project. An older agent without an explicit delegation needs its owner to confirm these settings. Use Refresh tools after changing the event definition. Reconnecting alone does not refresh definitions.
2. Run Web Work first, then the dot, separately. Replace CHANNEL with work or dot, and PLUGIN with the private plugin name. In a new Web Work conversation or directly in the dot, send:

   ~~~text
   （Aigile 測試，假資料）Create a single event-triggered task named zz-aigile-6-CHANNEL using only @PLUGIN. Subscribe to MCP event aigile.test with {"channel":"CHANNEL"}, immediate, no time schedule. On wake only, call aigile_test_pending once with channel CHANNEL. Include signal from the event data if available. Even if the payload is missing call it with just the channel. Reply only with the returned identifier. No other apps, agents or browser. Do not read now.
   ~~~

3. Verify chatgpt.test.subscribe in the workspace audit log. This means the Standard Webhooks verification challenge was echoed, not that the agent ran. Close that conversation tab. Record the close time. **Only then**, as the Aigile human owner, issue the following request via an authenticated Aigile client. Use the external participantId from GET /api/my-ais. Never put any credential or the returned identifier into ChatGPT.

   ~~~http
   POST /api/chatgpt/test-events/:id
   Content-Type: application/json

   {"channel":"work"}
   ~~~

4. Record the response and compare GET /api/audit-log as the workspace administrator. Correlate chatgpt.test.send, chatgpt.test.callback and chatgpt.test.read by eventId, channel and item. Only a random signal is sent in data. The tool returns the separately generated item. A matching signal proves the marker made it into the tool call; absent means the call omitted it, not proof of where it was lost. Channel is a test label, not an authenticated ChatGPT surface. Keep runs isolated and do not prompt again.
5. Report the time from send to the first matching read, not the platform's internal start time (unknown). Allow five minutes for observation. Count every attempt, including callback errors and no reads. An accepted callback with no matching read is inconclusive for execution and does not pass. Reads do not consume the item. A repeated trigger returns 409; no automatic resend. Subscriptions are finite (up to 30 minutes), renew under the same grant, and stop serving the test on cancellation or expiry.
6. Stop and delete the named task in ChatGPT, reload the task list, and check chatgpt.test.unsubscribe. Disconnect alone may not cancel the platform task. Aigile disconnect or replacement of the grant removes both stored callbacks, including encrypted secrets. Repeat separately with dot in the prompt and request body.

## Local evidence

Run node scripts/chatgpt-oauth-test.js and node scripts/chatgpt-events-test.js (both turn on the test tools in their configuration; node scripts/chatgpt-multi-project-test.js checks they are absent otherwise). These exercise HTTP, OAuth and MCP with a local replacement for the external receiver, **not ChatGPT**. The receiver independently verifies HMAC signatures. Cases include wrong echo, blocked destination, renewal, app restart, other owner, 200 before any read, reads with and without signal, 410 with the item still retrievable, duplicate trigger, expiry, removed delegation, unsubscribe and disconnect.

## Live attempt, 2026-12-12 UTC

The public test station upgraded from 876855a to 1aa0e10 without resetting the grant. Both scopes and the original test card survived. The private plugin's Refresh tools action was invoked; event discovery was not independently verified. Dot onboarding used the default name, skipped Google, and did not enable local computer access. The meter showed 7% five-hour and 85% weekly remaining before setup. At 19:57 UTC Web Work disabled Send and displayed an out-of-usage prompt until 04:52 local time. All ChatGPT interaction stopped before either request was submitted. No post-run meter reading. No cloud agent, paid usage or task creation.

| Surface | Subscription | Callback sent / accepted | Agent ran | Tool / item | Send-to-read |
| --- | --- | --- | --- | --- | --- |
| Web Work | Not submitted: usage limit | No / n/a | Not tested | None | n/a |
| Dot | Not submitted: same stop condition | No / n/a | Not tested | None | n/a |

At 19:57:50 UTC the station had zero nonempty test subscriptions and zero chatgpt.test.* audit entries. No test identifiers were generated. Neither surface passed live acceptance. Repeat the steps above on the integrated RBAC build once usage is available.
