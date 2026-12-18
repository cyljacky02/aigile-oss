# Evidence live30b-full

Station https://aigile-dev.tailbcdf75.ts.net · window 2026-12-13T05:45:00.000Z → 2026-12-13T06:06:00.000Z · agent p_dCvH1u6hrKorakfF · collected 2026-12-13T06:07:27.175Z

Redacted: no tokens, credentials, hashes, card titles, message text, notes or chat text. "unknown" = not observable from Aigile.

## Event ledger (denominator = every eligible event, delivered or not)

Eligible events: **2**. Recovery totals (server): `{"events":11,"delivered":11,"readBack":9,"renotified":1,"ownerReminded":3,"results":{"completed":7,"awaiting_owner":2,"timed_out":1,"resolved":1},"reasons":{"tracking_ended":2,"no_follow_up":1}}`

| Surface | events | delivered | read back | completed (normal) | recovered | open | other |
|---|---|---|---|---|---|---|---|
| dot | 2 | 2 | 1 | 1 | 0 | 0 | 1 |

| kind | item | card | occurred | detected | surface | delivered (HTTP) | read back | occurred→read s | agent start | task | result | path | reason | renotified | owner reminded |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| rule_run | rrun_PCyBjBEe3ItwIIPD | — | 2026-12-13T05:54:01.022Z | 2026-12-13T05:54:01.022Z | dot | 2026-12-13T05:54:01.668Z (200) | — | — | unknown | — | completed | normal | — | 0 | — |
| alert | alert-da18f265-5a0e-4362-9aa3-0a6fe5eadee0 | ZZJ-218 | 2026-12-13T05:53:10.814Z | 2026-12-13T05:53:10.826Z | dot | 2026-12-13T05:53:11.570Z (200) | 2026-12-13T05:53:24.450Z | 13.6 | unknown | awaiting_owner | awaiting_owner | - | tracking_ended | 0 | 2026-12-13T05:59:01.023Z |

## Activity by action / result / surface

| action result surface | n |
|---|---|
| secretary.tracking.stop allowed | 4 |
| secretary.rule.pause allowed | 1 |
| secretary.summary allowed | 2 |
| secretary.dispatch.track allowed | 1 |
| secretary.coordination.read allowed | 8 |
| secretary.cross_project.summary allowed | 4 |
| secretary.tracking.read allowed unknown | 4 |
| chatgpt.tracking.read - unknown | 1 |
| secretary.tracking.remind_owner failed | 1 |
| secretary.rule.result allowed unknown | 1 |
| secretary.tracking.read allowed dot | 8 |
| chatgpt.tracking.read - dot | 2 |
| secretary.tracking.deliver allowed dot | 2 |
| chatgpt.tracking.callback - | 2 |
| secretary.rule.run allowed | 1 |
| secretary.tracking.task allowed dot | 2 |
| secretary.read allowed | 1 |
| secretary.tracking.subscribe allowed dot | 4 |
| secretary.rule.resume allowed | 1 |
| secretary.standing.create allowed | 1 |
| chatgpt.consent allowed | 1 |
| secretary.improvement.monitors allowed | 1 |
| secretary.sharing allowed | 1 |
| secretary.delegate allowed | 1 |

## Admin audit by action

| action | n |
|---|---|
| secretary.tracking.stop | 4 |
| secretary.rule.pause | 1 |
| chatgpt.disconnect | 2 |
| secretary.dispatch.track | 3 |
| secretary.read | 5 |
| secretary.coordination.read | 16 |
| secretary.improvement.suggest | 8 |
| secretary.workflow.read | 2 |
| secretary.cross_project.summary | 12 |
| secretary.summary | 6 |
| chatgpt.consent | 3 |
| secretary.sharing | 2 |
| secretary.delegate | 2 |
| secretary.tracking.read | 12 |
| chatgpt.tracking.read | 3 |
| secretary.tracking.remind_owner | 1 |
| secretary.rule.result | 1 |
| secretary.tracking.deliver | 2 |
| chatgpt.tracking.callback | 2 |
| secretary.rule.run | 1 |
| secretary.tracking.task | 2 |
| secretary.tracking.subscribe | 4 |
| secretary.rule.resume | 1 |
| secretary.standing.create | 1 |
| secretary.improvement.monitors | 1 |

## Exactly-once checks (each must be 0)

```json
{
  "Q-dup-secretary-cards": 0,
  "Q-dup-asks": 0,
  "Q-dup-dispatch-cards": 0,
  "Q-dup-owner-reminders": 0
}
```

## Coordination asks

| card | monitor | stage |
|---|---|---|
| ZZJ-208 | blocked | stopped |
| ZZD-1 | contradiction | resolved |

## Subscriptions

| id | surface | state | started | ended / reason | last status |
|---|---|---|---|---|---|
| sub_013f46bafefbc27ddae9cf6acb2d46e5 | dot | ended | 2026-12-13T05:51:32.066Z | 2026-12-13T06:04:39.747Z unsubscribed | 200 |
| sub_7f98c5869edbb8216d8e1d8dd4ab9d41 | dot | ended | 2026-12-13T03:12:57.860Z | 2026-12-13T03:59:46.875Z unsubscribed | 200 |

Full rows: `evidence.json` (keys `api`, `db`).
