# Evidence live30-c-chat

Station https://aigile-dev.tailbcdf75.ts.net · window 2026-12-13T02:33:00.000Z → 2026-12-13T03:12:38.000Z · agent p_dCvH1u6hrKorakfF · collected 2026-12-13T04:01:58.882Z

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
| secretary.standing.create allowed | 1 |
| secretary.rule.create allowed | 2 |
| secretary.coordination.resolve allowed | 1 |
| secretary.coordination.track allowed | 1 |
| secretary.coordination.ask allowed | 1 |
| secretary.coordination.read allowed | 8 |
| secretary.improvement.suggest allowed | 4 |
| secretary.dispatch.track allowed | 1 |
| secretary.workflow.read allowed | 1 |
| secretary.read allowed | 4 |
| secretary.summary allowed | 3 |
| secretary.cross_project.summary allowed | 4 |
| secretary.card.update refused | 1 |
| secretary.card.create refused | 1 |
| chatgpt.consent allowed | 1 |
| secretary.improvement.monitors allowed | 1 |
| secretary.sharing allowed | 1 |
| secretary.delegate allowed | 1 |

## Admin audit by action

| action | n |
|---|---|
| secretary.standing.create | 1 |
| secretary.rule.create | 2 |
| secretary.coordination.resolve | 1 |
| secretary.coordination.track | 1 |
| secretary.coordination.ask | 1 |
| secretary.coordination.read | 16 |
| chatgpt.disconnect | 2 |
| secretary.dispatch.track | 3 |
| secretary.read | 8 |
| secretary.improvement.suggest | 12 |
| secretary.workflow.read | 3 |
| secretary.cross_project.summary | 12 |
| secretary.summary | 7 |
| chatgpt.consent | 3 |
| secretary.sharing | 2 |
| secretary.delegate | 2 |
| secretary.card.update | 1 |
| secretary.card.create | 1 |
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
| ZZJ-208 | blocked | asked |
| ZZD-1 | contradiction | resolved |

## Subscriptions

| id | surface | state | started | ended / reason | last status |
|---|---|---|---|---|---|
| sub_7f98c5869edbb8216d8e1d8dd4ab9d41 | dot | ended | 2026-12-13T03:12:57.860Z | 2026-12-13T03:59:46.875Z unsubscribed | 200 |

Full rows: `evidence.json` (keys `api`, `db`).
