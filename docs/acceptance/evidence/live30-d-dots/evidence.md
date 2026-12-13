# Evidence live30-d-dots

Station https://aigile-dev.tailbcdf75.ts.net · window 2026-12-13T03:12:38.000Z → 2026-12-13T04:01:30.000Z · agent p_dCvH1u6hrKorakfF · collected 2026-12-13T04:02:02.312Z

Redacted: no tokens, credentials, hashes, card titles, message text, notes or chat text. "unknown" = not observable from Aigile.

## Event ledger (denominator = every eligible event, delivered or not)

Eligible events: **9**. Recovery totals (server): `{"events":9,"delivered":9,"readBack":7,"renotified":1,"ownerReminded":2,"results":{"completed":6,"timed_out":1,"awaiting_owner":1,"resolved":1},"reasons":{"no_follow_up":1,"tracking_ended":1}}`

| Surface | events | delivered | read back | completed (normal) | recovered | open | other |
|---|---|---|---|---|---|---|---|
| dot | 9 | 9 | 4 | 6 | 0 | 0 | 3 |

| kind | item | card | occurred | detected | surface | delivered (HTTP) | read back | occurred→read s | agent start | task | result | path | reason | renotified | owner reminded |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| alert | alert-eb2f1899-fa67-470b-87d6-20f67666265a | ZZJ-214 | 2026-12-13T03:57:51.101Z | 2026-12-13T03:57:51.103Z | dot | 2026-12-13T03:57:51.632Z (200) | 2026-12-13T03:58:03.116Z | 12 | unknown | completed | completed | normal | — | 0 | — |
| rule_run | rrun_zsAi1aP9AdUBoKfN | — | 2026-12-13T03:55:00.000Z | 2026-12-13T03:55:01.126Z | dot | 2026-12-13T03:55:02.118Z (200) | — | — | unknown | — | completed | normal | — | 0 | — |
| rule_run | rrun_EtZmthQzoRM74wnw | — | 2026-12-13T03:38:01.104Z | 2026-12-13T03:38:01.104Z | dot | 2026-12-13T03:38:01.811Z (200) | — | — | unknown | — | timed_out | - | no_follow_up | 1 | 2026-12-13T03:48:01.119Z |
| alert | alert-678f75e3-6fba-4320-b81a-92473816a20e | ZZJ-213 | 2026-12-13T03:36:46.516Z | 2026-12-13T03:36:46.525Z | dot | 2026-12-13T03:36:47.467Z (200) | 2026-12-13T03:48:25.630Z | 699.1 | unknown | awaiting_owner | awaiting_owner | - | tracking_ended | 0 | 2026-12-13T03:48:01.119Z |
| alert | alert-24257e67-225d-479a-8a0c-056bfefdf30c | ZZJ-212 | 2026-12-13T03:34:25.913Z | 2026-12-13T03:34:25.922Z | dot | 2026-12-13T03:34:26.977Z (200) | — | — | unknown | pending | resolved | - | — | 0 | — |
| rule_run | rrun_CaOeWj44WFlGrhP2 | — | 2026-12-13T03:17:01.086Z | 2026-12-13T03:17:01.086Z | dot | 2026-12-13T03:17:01.863Z (200) | — | — | unknown | — | completed | normal | — | 0 | — |
| rule_run | rrun_iB3WblUCKwhSVcpQ | — | 2026-12-13T03:17:01.086Z | 2026-12-13T03:17:01.086Z | dot | 2026-12-13T03:17:01.863Z (200) | — | — | unknown | — | completed | normal | — | 0 | — |
| alert | alert-d85ebbcc-f968-4d2b-9ab2-adef47dc5d49 | ZZJ-208 | 2026-12-13T03:16:30.897Z | 2026-12-13T03:16:30.906Z | dot | 2026-12-13T03:16:31.608Z (200) | 2026-12-13T03:16:44.144Z | 13.2 | unknown | completed | completed | normal | — | 0 | — |
| alert | alert-9abe2c67-2699-4e29-904f-11ba3cdb01bc | ZZJ-207 | 2026-12-13T03:16:29.425Z | 2026-12-13T03:16:29.437Z | dot | 2026-12-13T03:16:30.237Z (200) | 2026-12-13T03:16:44.144Z | 14.7 | unknown | completed | completed | normal | — | 0 | — |

## Activity by action / result / surface

| action result surface | n |
|---|---|
| secretary.tracking.stop allowed | 4 |
| secretary.tracking.read allowed dot | 28 |
| chatgpt.tracking.read - dot | 7 |
| secretary.tracking.task allowed unknown | 2 |
| secretary.tracking.read allowed unknown | 8 |
| chatgpt.tracking.read - unknown | 2 |
| secretary.tracking.deliver allowed dot | 9 |
| chatgpt.tracking.callback - | 9 |
| secretary.rule.pause allowed | 2 |
| secretary.summary allowed | 1 |
| secretary.coordination.read allowed | 16 |
| secretary.dispatch.track allowed | 4 |
| secretary.tracking.renew allowed | 2 |
| secretary.rule.result allowed unknown | 3 |
| secretary.tracking.task allowed dot | 6 |
| secretary.read allowed | 11 |
| secretary.rule.timeout failed | 1 |
| secretary.rule.renotify retry | 1 |
| secretary.rule.run allowed | 3 |
| secretary.resume allowed | 1 |
| secretary.pause allowed | 1 |
| secretary.cross_project.publish allowed | 2 |
| secretary.approval.approve allowed | 3 |
| secretary.approval.request allowed | 4 |
| secretary.cross_project.preview allowed | 1 |
| secretary.cross_project.preview refused | 1 |
| secretary.cross_project.summary allowed | 4 |
| secretary.card.dispatch allowed | 1 |
| secretary.dispatch allowed | 2 |
| secretary.card.update allowed | 1 |
| secretary.approval.reject refused | 1 |
| secretary.card.update refused | 2 |
| secretary.card.update failed | 1 |
| secretary.card.create duplicate | 1 |
| secretary.card.create allowed | 1 |
| secretary.coordination.ask allowed | 1 |
| secretary.dispatch.standing allowed | 1 |
| secretary.tracking.subscribe allowed dot | 4 |

## Admin audit by action

| action | n |
|---|---|
| secretary.tracking.stop | 4 |
| secretary.tracking.read | 36 |
| chatgpt.tracking.read | 9 |
| secretary.tracking.task | 8 |
| secretary.tracking.deliver | 9 |
| chatgpt.tracking.callback | 9 |
| secretary.rule.pause | 2 |
| secretary.summary | 1 |
| secretary.coordination.read | 16 |
| secretary.dispatch.track | 4 |
| secretary.tracking.renew | 2 |
| secretary.rule.result | 3 |
| secretary.read | 11 |
| secretary.rule.timeout | 1 |
| secretary.rule.renotify | 1 |
| secretary.rule.run | 3 |
| secretary.resume | 1 |
| secretary.pause | 1 |
| secretary.cross_project.publish | 2 |
| secretary.approval.approve | 3 |
| secretary.approval.request | 4 |
| secretary.cross_project.preview | 2 |
| secretary.cross_project.summary | 4 |
| secretary.card.dispatch | 1 |
| secretary.dispatch | 2 |
| secretary.card.update | 4 |
| secretary.approval.reject | 1 |
| secretary.card.create | 2 |
| secretary.coordination.ask | 1 |
| secretary.dispatch.standing | 1 |
| secretary.tracking.subscribe | 4 |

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
| ZZJ-208 | blocked | asked |
| ZZD-1 | contradiction | resolved |

## Subscriptions

| id | surface | state | started | ended / reason | last status |
|---|---|---|---|---|---|
| sub_7f98c5869edbb8216d8e1d8dd4ab9d41 | dot | ended | 2026-12-13T03:12:57.860Z | 2026-12-13T03:59:46.875Z unsubscribed | 200 |

Full rows: `evidence.json` (keys `api`, `db`).
