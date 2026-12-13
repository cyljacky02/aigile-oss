# live30c SQL supplement (slot A, read-only sqlite, 2026-12-13 UTC)

Build: `1daa0ee` (upgrade from `20e7763`, data kept; contains defect B fix `afb2cbd`). Agent `p_dCvH1u6hrKorakfF` (zz30-secretary). Projects: 甲 `prj_maZ29nWG3HDzu72y`, 乙 `prj_rkviD4SytjC1trgy`, 丙 (hidden) `prj_vr2szwwRI8aA57q5`, 丁 `prj_7yUniKogsCgVkjNa`, 戊 `prj_6ab0kl0z0b1k3m7L`. Only ids, states, enums and times; hashes replaced by `<hash>`.

## Subscriptions (this run)
```
id|surface|started_at|ended_at|end_reason|projects
sub_3e12c045dd0a20e5d9cbb973400bd591|dot|2026-12-13T07:39:40.940Z|2026-12-13T07:55:57.752Z|unsubscribed|["prj_maZ29nWG3HDzu72y","prj_rkviD4SytjC1trgy","prj_6ab0kl0z0b1k3m7L"]
```
Subscription projects after 丁 was lost (07:47:38) were 甲乙戊 (read at 07:48 with ended_at null, before the dot was paused); the row above shows the final value.

## Alerts created in this run (ZZD-6 has none)
```
id|card_number|project|blocked_since|detected_at|task_state|task_version|task_surface|task_position|task_at|wake_round
alert-cdb05ec5-e6b8-4e44-801d-9e49279a0634|ZZJ-219|prj_maZ29nWG3HDzu72y|2026-12-13T07:42:37.494Z|2026-12-13T07:44:19.594Z|awaiting_owner|2|dot|sub_3e12c045dd0a20e5d9cbb973400bd591|2026-12-13T07:44:45.736Z|0
alert-bf25611c-832d-4646-b4e0-dd0e0a48711b|ZZJ-220|prj_maZ29nWG3HDzu72y|2026-12-13T07:49:00.341Z|2026-12-13T07:49:00.352Z|awaiting_owner|2|dot|sub_3e12c045dd0a20e5d9cbb973400bd591|2026-12-13T07:49:21.715Z|0
```
## Deliveries (window)
```
subscription_id|item_id|kind|event_id|attempts|sent_at|first_accepted_at|last_status|wake_round
sub_3e12c045dd0a20e5d9cbb973400bd591|alert-cdb05ec5-e6b8-4e44-801d-9e49279a0634|alert|a1767d43-19e3-4f39-b614-052e59c25606|1|2026-12-13T07:44:19.598Z|2026-12-13T07:44:20.372Z|200|0
sub_3e12c045dd0a20e5d9cbb973400bd591|alert-bf25611c-832d-4646-b4e0-dd0e0a48711b|alert|63bf5452-d721-4c7f-837a-aa4c91fa11e9|1|2026-12-13T07:49:00.355Z|2026-12-13T07:49:00.997Z|200|0
```
## Deliveries and callbacks during the pause (07:41:04.799–07:44:19.524) — must be empty
```
```
```
```
## Reads (window)
```
item_id|position|surface|read_at
alert-678f75e3-6fba-4320-b81a-92473816a20e|sub_3e12c045dd0a20e5d9cbb973400bd591|dot|2026-12-13T07:44:32.240Z
alert-9abe2c67-2699-4e29-904f-11ba3cdb01bc|sub_3e12c045dd0a20e5d9cbb973400bd591|dot|2026-12-13T07:44:32.240Z
alert-cdb05ec5-e6b8-4e44-801d-9e49279a0634|sub_3e12c045dd0a20e5d9cbb973400bd591|dot|2026-12-13T07:44:32.240Z
alert-d85ebbcc-f968-4d2b-9ab2-adef47dc5d49|sub_3e12c045dd0a20e5d9cbb973400bd591|dot|2026-12-13T07:44:32.240Z
alert-da18f265-5a0e-4362-9aa3-0a6fe5eadee0|sub_3e12c045dd0a20e5d9cbb973400bd591|dot|2026-12-13T07:44:32.240Z
alert-eb2f1899-fa67-470b-87d6-20f67666265a|sub_3e12c045dd0a20e5d9cbb973400bd591|dot|2026-12-13T07:44:32.240Z
alert-bf25611c-832d-4646-b4e0-dd0e0a48711b|sub_3e12c045dd0a20e5d9cbb973400bd591|dot|2026-12-13T07:49:12.044Z
alert-678f75e3-6fba-4320-b81a-92473816a20e|ses_c5db74f9c1fa34d999d39c868ad9b0f7|unknown|2026-12-13T07:50:32.982Z
alert-9abe2c67-2699-4e29-904f-11ba3cdb01bc|ses_c5db74f9c1fa34d999d39c868ad9b0f7|unknown|2026-12-13T07:50:32.982Z
alert-bf25611c-832d-4646-b4e0-dd0e0a48711b|ses_c5db74f9c1fa34d999d39c868ad9b0f7|unknown|2026-12-13T07:50:32.982Z
alert-cdb05ec5-e6b8-4e44-801d-9e49279a0634|ses_c5db74f9c1fa34d999d39c868ad9b0f7|unknown|2026-12-13T07:50:32.982Z
alert-d85ebbcc-f968-4d2b-9ab2-adef47dc5d49|ses_c5db74f9c1fa34d999d39c868ad9b0f7|unknown|2026-12-13T07:50:32.982Z
alert-da18f265-5a0e-4362-9aa3-0a6fe5eadee0|ses_c5db74f9c1fa34d999d39c868ad9b0f7|unknown|2026-12-13T07:50:32.982Z
alert-eb2f1899-fa67-470b-87d6-20f67666265a|ses_c5db74f9c1fa34d999d39c868ad9b0f7|unknown|2026-12-13T07:50:32.982Z
```
## Lost marks for the connection (after 07:47:38, cleared by the new consent at 07:58:40)
At 07:48 (before the new consent):
```
key
chatgpt-lost:h:<hash>:prj_7yUniKogsCgVkjNa
```
After the new consent:
```
lost_marks
0
```
## Connection
```
ai_id|scope|project|expires
p_dCvH1u6hrKorakfF|cards.read cards.write events.subscribe|prj_maZ29nWG3HDzu72y|2027-01-12 07:58:40
```
## 丁 activity in the audit log (none between the loss at seq 401 and the new consent at seq 424)
```
seq|at|action|result
376|2026-12-13T07:39:40.945Z|secretary.tracking.subscribe|allowed
387|2026-12-13T07:44:32.241Z|secretary.tracking.read|allowed
393|2026-12-13T07:44:40.824Z|secretary.coordination.read|allowed
399|2026-12-13T07:46:51.375Z|secretary.summary|allowed
401|2026-12-13T07:47:38.921Z|secretary.tracking.stop|refused
425|2026-12-13T07:59:21.478Z|secretary.summary|allowed
426|2026-12-13T07:59:23.505Z|secretary.read|allowed
```
## Audit seq 374–426 (this run)
```
seq|at|action|project|result|surface
374|2026-12-13T07:39:40.943Z|secretary.tracking.subscribe|prj_maZ29nWG3HDzu72y|allowed|dot
375|2026-12-13T07:39:40.944Z|secretary.tracking.subscribe|prj_rkviD4SytjC1trgy|allowed|dot
376|2026-12-13T07:39:40.945Z|secretary.tracking.subscribe|prj_7yUniKogsCgVkjNa|allowed|dot
377|2026-12-13T07:39:40.945Z|secretary.tracking.subscribe|prj_6ab0kl0z0b1k3m7L|allowed|dot
378|2026-12-13T07:41:04.863Z|secretary.pause||allowed|
379|2026-12-13T07:41:26.212Z|secretary.tracking.read||refused|unknown
380|2026-12-13T07:41:29.546Z|chatgpt.release|prj_maZ29nWG3HDzu72y|withheld|
381|2026-12-13T07:44:19.586Z|secretary.resume||allowed|
382|2026-12-13T07:44:20.372Z|chatgpt.tracking.callback|||
383|2026-12-13T07:44:20.373Z|secretary.tracking.deliver|prj_maZ29nWG3HDzu72y|allowed|dot
384|2026-12-13T07:44:32.241Z|chatgpt.tracking.read|||dot
385|2026-12-13T07:44:32.241Z|secretary.tracking.read|prj_maZ29nWG3HDzu72y|allowed|dot
386|2026-12-13T07:44:32.241Z|secretary.tracking.read|prj_rkviD4SytjC1trgy|allowed|dot
387|2026-12-13T07:44:32.241Z|secretary.tracking.read|prj_7yUniKogsCgVkjNa|allowed|dot
388|2026-12-13T07:44:32.241Z|secretary.tracking.read|prj_6ab0kl0z0b1k3m7L|allowed|dot
389|2026-12-13T07:44:36.365Z|secretary.tracking.task|prj_maZ29nWG3HDzu72y|allowed|dot
390|2026-12-13T07:44:39.954Z|secretary.read|prj_maZ29nWG3HDzu72y|allowed|
391|2026-12-13T07:44:40.824Z|secretary.coordination.read|prj_maZ29nWG3HDzu72y|allowed|
392|2026-12-13T07:44:40.824Z|secretary.coordination.read|prj_rkviD4SytjC1trgy|allowed|
393|2026-12-13T07:44:40.824Z|secretary.coordination.read|prj_7yUniKogsCgVkjNa|allowed|
394|2026-12-13T07:44:40.824Z|secretary.coordination.read|prj_6ab0kl0z0b1k3m7L|allowed|
395|2026-12-13T07:44:45.737Z|secretary.tracking.task|prj_maZ29nWG3HDzu72y|allowed|dot
396|2026-12-13T07:46:42.514Z|secretary.summary|prj_6ab0kl0z0b1k3m7L|allowed|
397|2026-12-13T07:46:46.258Z|secretary.summary|prj_maZ29nWG3HDzu72y|allowed|
398|2026-12-13T07:46:49.291Z|secretary.summary|prj_rkviD4SytjC1trgy|allowed|
399|2026-12-13T07:46:51.375Z|secretary.summary|prj_7yUniKogsCgVkjNa|allowed|
400|2026-12-13T07:47:38.917Z|secretary.delegate||allowed|
401|2026-12-13T07:47:38.921Z|secretary.tracking.stop|prj_7yUniKogsCgVkjNa|refused|
402|2026-12-13T07:47:43.901Z|secretary.delegate||allowed|
403|2026-12-13T07:49:00.997Z|chatgpt.tracking.callback|||
404|2026-12-13T07:49:00.998Z|secretary.tracking.deliver|prj_maZ29nWG3HDzu72y|allowed|dot
405|2026-12-13T07:49:12.045Z|chatgpt.tracking.read|||dot
406|2026-12-13T07:49:12.045Z|secretary.tracking.read|prj_maZ29nWG3HDzu72y|allowed|dot
407|2026-12-13T07:49:12.045Z|secretary.tracking.read|prj_rkviD4SytjC1trgy|allowed|dot
408|2026-12-13T07:49:12.045Z|secretary.tracking.read|prj_6ab0kl0z0b1k3m7L|allowed|dot
409|2026-12-13T07:49:17.415Z|secretary.tracking.task|prj_maZ29nWG3HDzu72y|allowed|dot
410|2026-12-13T07:49:19.293Z|secretary.read|prj_maZ29nWG3HDzu72y|allowed|
411|2026-12-13T07:49:19.446Z|secretary.coordination.read|prj_maZ29nWG3HDzu72y|allowed|
412|2026-12-13T07:49:19.446Z|secretary.coordination.read|prj_rkviD4SytjC1trgy|allowed|
413|2026-12-13T07:49:19.446Z|secretary.coordination.read|prj_6ab0kl0z0b1k3m7L|allowed|
414|2026-12-13T07:49:21.716Z|secretary.tracking.task|prj_maZ29nWG3HDzu72y|allowed|dot
415|2026-12-13T07:50:32.982Z|chatgpt.tracking.read|||unknown
416|2026-12-13T07:50:32.983Z|secretary.tracking.read|prj_maZ29nWG3HDzu72y|allowed|unknown
417|2026-12-13T07:50:32.983Z|secretary.tracking.read|prj_rkviD4SytjC1trgy|allowed|unknown
418|2026-12-13T07:50:32.983Z|secretary.tracking.read|prj_6ab0kl0z0b1k3m7L|allowed|unknown
419|2026-12-13T07:50:35.039Z|secretary.summary|prj_maZ29nWG3HDzu72y|allowed|
420|2026-12-13T07:52:47.236Z|secretary.summary|prj_maZ29nWG3HDzu72y|allowed|
421|2026-12-13T07:55:57.753Z|secretary.tracking.stop|prj_maZ29nWG3HDzu72y|allowed|
422|2026-12-13T07:55:57.753Z|secretary.tracking.stop|prj_rkviD4SytjC1trgy|allowed|
423|2026-12-13T07:55:57.754Z|secretary.tracking.stop|prj_6ab0kl0z0b1k3m7L|allowed|
424|2026-12-13T07:58:40.965Z|chatgpt.consent|prj_maZ29nWG3HDzu72y|allowed|
425|2026-12-13T07:59:21.478Z|secretary.summary|prj_7yUniKogsCgVkjNa|allowed|
426|2026-12-13T07:59:23.505Z|secretary.read|prj_7yUniKogsCgVkjNa|allowed|
```
