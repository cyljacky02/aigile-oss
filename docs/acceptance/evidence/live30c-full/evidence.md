# Evidence live30c-full

Station https://aigile-dev.tailbcdf75.ts.net · window 2026-12-13T07:36:00.000Z → 2026-12-13T08:01:00.000Z · agent p_dCvH1u6hrKorakfF · collected 2026-12-13T08:00:43.413Z

Redacted: no tokens, credentials, hashes, card titles, message text, notes or chat text. "unknown" = not observable from Aigile.

## Event ledger (denominator = every eligible event, delivered or not)

Eligible events: **2**. Recovery totals (server): `{"events":13,"delivered":13,"readBack":11,"renotified":1,"ownerReminded":3,"results":{"awaiting_owner":4,"completed":7,"timed_out":1,"resolved":1},"reasons":{"tracking_ended":4,"no_follow_up":1}}`

| Surface | events | delivered | read back | completed (normal) | recovered | open | other |
|---|---|---|---|---|---|---|---|
| dot | 2 | 2 | 2 | 0 | 0 | 0 | 2 |

| kind | item | card | occurred | detected | surface | delivered (HTTP) | read back | occurred→read s | agent start | task | result | path | reason | renotified | owner reminded |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| alert | alert-bf25611c-832d-4646-b4e0-dd0e0a48711b | ZZJ-220 | 2026-12-13T07:49:00.341Z | 2026-12-13T07:49:00.352Z | dot | 2026-12-13T07:49:00.997Z (200) | 2026-12-13T07:49:12.044Z | 11.7 | unknown | awaiting_owner | awaiting_owner | - | tracking_ended | 0 | — |
| alert | alert-cdb05ec5-e6b8-4e44-801d-9e49279a0634 | ZZJ-219 | 2026-12-13T07:42:37.494Z | 2026-12-13T07:44:19.594Z | dot | 2026-12-13T07:44:20.372Z (200) | 2026-12-13T07:44:32.240Z | 114.7 | unknown | awaiting_owner | awaiting_owner | - | tracking_ended | 0 | — |

## Activity by action / result / surface

| action result surface | n |
|---|---|
| secretary.read allowed | 3 |
| secretary.summary allowed | 7 |
| chatgpt.consent allowed | 1 |
| secretary.tracking.stop allowed | 3 |
| secretary.tracking.read allowed unknown | 3 |
| chatgpt.tracking.read - unknown | 1 |
| secretary.tracking.task allowed dot | 4 |
| secretary.coordination.read allowed | 7 |
| secretary.tracking.read allowed dot | 7 |
| chatgpt.tracking.read - dot | 2 |
| secretary.tracking.deliver allowed dot | 2 |
| chatgpt.tracking.callback - | 2 |
| secretary.delegate allowed | 3 |
| secretary.tracking.stop refused | 1 |
| secretary.resume allowed | 1 |
| chatgpt.release withheld | 1 |
| secretary.tracking.read refused unknown | 1 |
| secretary.pause allowed | 1 |
| secretary.tracking.subscribe allowed dot | 4 |
| secretary.improvement.monitors allowed | 1 |
| secretary.sharing allowed | 1 |

## Admin audit by action

| action | n |
|---|---|
| secretary.read | 3 |
| secretary.summary | 7 |
| chatgpt.consent | 1 |
| secretary.tracking.stop | 4 |
| secretary.tracking.read | 11 |
| chatgpt.tracking.read | 3 |
| secretary.tracking.task | 4 |
| secretary.coordination.read | 7 |
| secretary.tracking.deliver | 2 |
| chatgpt.tracking.callback | 2 |
| secretary.delegate | 3 |
| secretary.resume | 1 |
| chatgpt.release | 1 |
| secretary.pause | 1 |
| secretary.tracking.subscribe | 4 |
| secretary.improvement.monitors | 1 |
| secretary.sharing | 1 |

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
| sub_3e12c045dd0a20e5d9cbb973400bd591 | dot | ended | 2026-12-13T07:39:40.940Z | 2026-12-13T07:55:57.752Z unsubscribed | 200 |
| sub_013f46bafefbc27ddae9cf6acb2d46e5 | dot | ended | 2026-12-13T05:51:32.066Z | 2026-12-13T06:04:39.747Z unsubscribed | 200 |
| sub_7f98c5869edbb8216d8e1d8dd4ab9d41 | dot | ended | 2026-12-13T03:12:57.860Z | 2026-12-13T03:59:46.875Z unsubscribed | 200 |

Full rows: `evidence.json` (keys `api`, `db`).
