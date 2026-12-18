# Evidence live30-l-lifecycle

Station https://aigile-dev.tailbcdf75.ts.net · window 2026-12-13T04:01:30.000Z → 2026-12-13T04:48:41.315Z · agent p_dCvH1u6hrKorakfF · collected 2026-12-13T04:48:44.517Z

Redacted: no tokens, credentials, hashes, card titles, message text, notes or chat text. "unknown" = not observable from Aigile.

## Event ledger (denominator = every eligible event, delivered or not)

Eligible events: **0**. Recovery totals (server): `{"events":9,"delivered":9,"readBack":7,"renotified":1,"ownerReminded":2,"results":{"completed":6,"timed_out":1,"awaiting_owner":1,"resolved":1},"reasons":{"no_follow_up":1,"tracking_ended":1}}`

| Surface | events | delivered | read back | completed (normal) | recovered | open | other |
|---|---|---|---|---|---|---|---|

| kind | item | card | occurred | detected | surface | delivered (HTTP) | read back | occurred→read s | agent start | task | result | path | reason | renotified | owner reminded |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|

## Activity by action / result / surface

| action result surface | n |
|---|---|
| chatgpt.disconnect owner | 1 |
| secretary.read allowed | 6 |
| chatgpt.consent allowed | 1 |
| secretary.coordination.stop refused | 1 |
| secretary.delegate allowed | 2 |
| secretary.card.create refused | 1 |
| secretary.coordination.timeout failed | 1 |
| secretary.standing.end refused | 3 |
| secretary.dispatch.standing allowed | 4 |
| secretary.dispatch allowed | 3 |
| secretary.dispatch.track allowed | 1 |
| secretary.standing.create allowed | 2 |
| secretary.dispatch.standing refused | 1 |
| secretary.sharing allowed | 2 |
| secretary.summary allowed | 5 |
| secretary.read refused | 1 |

## Admin audit by action

| action | n |
|---|---|
| chatgpt.disconnect | 1 |
| secretary.read | 7 |
| chatgpt.consent | 1 |
| secretary.policy | 2 |
| secretary.coordination.stop | 1 |
| secretary.delegate | 2 |
| secretary.card.create | 1 |
| secretary.coordination.timeout | 1 |
| secretary.standing.end | 3 |
| secretary.dispatch.standing | 5 |
| secretary.dispatch | 3 |
| secretary.dispatch.track | 1 |
| secretary.standing.create | 2 |
| secretary.sharing | 2 |
| secretary.summary | 5 |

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
| sub_7f98c5869edbb8216d8e1d8dd4ab9d41 | dot | ended | 2026-12-13T03:12:57.860Z | 2026-12-13T03:59:46.875Z unsubscribed | 200 |

Full rows: `evidence.json` (keys `api`, `db`).
