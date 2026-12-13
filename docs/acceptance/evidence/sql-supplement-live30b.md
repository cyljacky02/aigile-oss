# live30b SQL supplement (slot A, read-only sqlite, 2026-12-13 UTC)

Build: `20e7763` (upgrade from `b4caa24`, data kept). Agent `p_dCvH1u6hrKorakfF` (zz30-secretary). Only ids, states, enums and times.

## Step 7: alert task for ZZJ-218 (and ZZJ-207 / ZZJ-213 from run 1 for contrast)
```
card_number|detected_at|task_state|task_version|task_surface|task_position|task_at|resolved_at|wake_round
ZZJ-207|2026-12-13T03:16:29.437Z|completed|3|unknown|rule_run|2026-12-13T03:18:01.081Z||0
ZZJ-213|2026-12-13T03:36:46.525Z|awaiting_owner|2|dot|sub_7f98c5869edbb8216d8e1d8dd4ab9d41|2026-12-13T03:48:40.997Z||0
ZZJ-218|2026-12-13T05:53:10.826Z|awaiting_owner|2|dot|sub_013f46bafefbc27ddae9cf6acb2d46e5|2026-12-13T05:53:38.387Z||0
```

## Deliveries (window)
```
subscription_id|item_id|kind|attempts|sent_at|accepted_at|last_status|wake_round
sub_013f46bafefbc27ddae9cf6acb2d46e5|alert-da18f265-5a0e-4362-9aa3-0a6fe5eadee0|alert|1|2026-12-13T05:53:10.829Z|2026-12-13T05:53:11.570Z|200|0
sub_013f46bafefbc27ddae9cf6acb2d46e5|rrun_PCyBjBEe3ItwIIPD|rule_run|1|2026-12-13T05:54:01.043Z|2026-12-13T05:54:01.668Z|200|0
```

## Reads (window)
```
item_id|position|surface|read_at
alert-9abe2c67-2699-4e29-904f-11ba3cdb01bc|sub_013f46bafefbc27ddae9cf6acb2d46e5|dot|2026-12-13T05:53:24.450Z
alert-d85ebbcc-f968-4d2b-9ab2-adef47dc5d49|sub_013f46bafefbc27ddae9cf6acb2d46e5|dot|2026-12-13T05:53:24.450Z
alert-678f75e3-6fba-4320-b81a-92473816a20e|sub_013f46bafefbc27ddae9cf6acb2d46e5|dot|2026-12-13T05:53:24.450Z
alert-eb2f1899-fa67-470b-87d6-20f67666265a|sub_013f46bafefbc27ddae9cf6acb2d46e5|dot|2026-12-13T05:53:24.450Z
alert-da18f265-5a0e-4362-9aa3-0a6fe5eadee0|sub_013f46bafefbc27ddae9cf6acb2d46e5|dot|2026-12-13T05:53:24.450Z
rrun_PCyBjBEe3ItwIIPD|rules_p_dCvH1u6hrKorakfF_unknown|unknown|2026-12-13T05:54:24.466Z
alert-9abe2c67-2699-4e29-904f-11ba3cdb01bc|ses_dcbd349876ef19aad15b5712ca00872e|unknown|2026-12-13T05:59:32.514Z
alert-d85ebbcc-f968-4d2b-9ab2-adef47dc5d49|ses_dcbd349876ef19aad15b5712ca00872e|unknown|2026-12-13T05:59:32.514Z
alert-678f75e3-6fba-4320-b81a-92473816a20e|ses_dcbd349876ef19aad15b5712ca00872e|unknown|2026-12-13T05:59:32.514Z
alert-eb2f1899-fa67-470b-87d6-20f67666265a|ses_dcbd349876ef19aad15b5712ca00872e|unknown|2026-12-13T05:59:32.514Z
alert-da18f265-5a0e-4362-9aa3-0a6fe5eadee0|ses_dcbd349876ef19aad15b5712ca00872e|unknown|2026-12-13T05:59:32.514Z
```

## Rule run
```
id|rule_id|state|created_at|notified_at|due_at|closed_at|wake_round
rrun_PCyBjBEe3ItwIIPD|rule_hDTkj7Ag9ukKFbZo|completed|2026-12-13T05:54:01.022Z|2026-12-13T05:54:01.022Z|2026-12-13T05:59:01.022Z|2026-12-13T05:54:29.083Z|0
```

## Follow-ups
```
item_id|since|state|reason|owner_reminded_at|closed_at|updated_at
alert-da18f265-5a0e-4362-9aa3-0a6fe5eadee0|2026-12-13T06:05:01.033Z|owner_reminded|tracking_ended|2026-12-13T05:59:01.023Z||2026-12-13T06:05:01.033Z
```

## Owner inbox (dms, system rows; first 12 chars of text only)
```
seq|id|from_id|text_prefix|created_at
7|dm_rrun_PCyBjBEe3ItwIIPD|system|[規則] 「規則一：受阻|2026-12-13T05:54:01.022Z
8|dm_followup_alert-da18f265-5a0e-4362-9aa3-0a6fe5eadee0|system|[追蹤] ZZJ-218|2026-12-13T05:59:01.023Z
```

## Subscriptions
```
id|surface|started_at|ended_at|end_reason|last_sent_at|last_status
sub_7f98c5869edbb8216d8e1d8dd4ab9d41|dot|2026-12-13T03:12:57.860Z|2026-12-13T03:59:46.875Z|unsubscribed|2026-12-13T03:57:51.632Z|200
sub_013f46bafefbc27ddae9cf6acb2d46e5|dot|2026-12-13T05:51:32.066Z|2026-12-13T06:04:39.747Z|unsubscribed|2026-12-13T05:54:01.668Z|200
```

## Attachment message and file (the canary file name is not reproduced)
```
message_id|project|author_id|created_at|file_id|size|canary_named
msg_PHbxmpqDj7yyS3YD|prj_maZ29nWG3HDzu72y|p_oyLrpQXRoh1hzuqv|2026-12-13T06:01:16.437Z|file_6VkwZIiu0Ulrn7iS|70|1
```

## Audit seq 274-370 (action, result, surface, target)
```
seq|at|action|result|surface|target_id
274|2026-12-13T05:45:27.364Z|secretary.delegate|allowed||p_dCvH1u6hrKorakfF
275|2026-12-13T05:45:27.486Z|secretary.sharing|allowed||p_dCvH1u6hrKorakfF
276|2026-12-13T05:45:27.610Z|secretary.improvement.monitors|allowed||p_dCvH1u6hrKorakfF
277|2026-12-13T05:48:21.646Z|chatgpt.consent|allowed||p_dCvH1u6hrKorakfF
278|2026-12-13T05:48:42.611Z|secretary.standing.create|allowed||p_dCvH1u6hrKorakfF
279|2026-12-13T05:48:43.266Z|secretary.rule.resume|allowed||p_dCvH1u6hrKorakfF
280|2026-12-13T05:51:32.068Z|secretary.tracking.subscribe|allowed|dot|p_dCvH1u6hrKorakfF
281|2026-12-13T05:51:32.068Z|secretary.tracking.subscribe|allowed|dot|p_dCvH1u6hrKorakfF
282|2026-12-13T05:51:32.069Z|secretary.tracking.subscribe|allowed|dot|p_dCvH1u6hrKorakfF
283|2026-12-13T05:51:32.069Z|secretary.tracking.subscribe|allowed|dot|p_dCvH1u6hrKorakfF
284|2026-12-13T05:53:11.570Z|chatgpt.tracking.callback|||p_dCvH1u6hrKorakfF
285|2026-12-13T05:53:11.572Z|secretary.tracking.deliver|allowed|dot|p_dCvH1u6hrKorakfF
286|2026-12-13T05:53:24.451Z|chatgpt.tracking.read||dot|p_dCvH1u6hrKorakfF
287|2026-12-13T05:53:24.451Z|secretary.tracking.read|allowed|dot|p_dCvH1u6hrKorakfF
288|2026-12-13T05:53:24.452Z|secretary.tracking.read|allowed|dot|p_dCvH1u6hrKorakfF
289|2026-12-13T05:53:24.452Z|secretary.tracking.read|allowed|dot|p_dCvH1u6hrKorakfF
290|2026-12-13T05:53:24.452Z|secretary.tracking.read|allowed|dot|p_dCvH1u6hrKorakfF
291|2026-12-13T05:53:28.315Z|secretary.tracking.task|allowed|dot|p_dCvH1u6hrKorakfF
292|2026-12-13T05:53:32.600Z|secretary.read|allowed||p_dCvH1u6hrKorakfF
293|2026-12-13T05:53:34.555Z|secretary.coordination.read|allowed||p_dCvH1u6hrKorakfF
294|2026-12-13T05:53:34.556Z|secretary.coordination.read|allowed||p_dCvH1u6hrKorakfF
295|2026-12-13T05:53:34.556Z|secretary.coordination.read|allowed||p_dCvH1u6hrKorakfF
296|2026-12-13T05:53:34.556Z|secretary.coordination.read|allowed||p_dCvH1u6hrKorakfF
297|2026-12-13T05:53:38.387Z|secretary.tracking.task|allowed|dot|p_dCvH1u6hrKorakfF
298|2026-12-13T05:54:01.037Z|secretary.rule.run|allowed||p_dCvH1u6hrKorakfF
299|2026-12-13T05:54:01.668Z|chatgpt.tracking.callback|||p_dCvH1u6hrKorakfF
300|2026-12-13T05:54:01.670Z|secretary.tracking.deliver|allowed|dot|p_dCvH1u6hrKorakfF
301|2026-12-13T05:54:24.830Z|chatgpt.tracking.read||dot|p_dCvH1u6hrKorakfF
302|2026-12-13T05:54:24.831Z|secretary.tracking.read|allowed|dot|p_dCvH1u6hrKorakfF
303|2026-12-13T05:54:24.832Z|secretary.tracking.read|allowed|dot|p_dCvH1u6hrKorakfF
304|2026-12-13T05:54:24.832Z|secretary.tracking.read|allowed|dot|p_dCvH1u6hrKorakfF
305|2026-12-13T05:54:24.832Z|secretary.tracking.read|allowed|dot|p_dCvH1u6hrKorakfF
306|2026-12-13T05:54:29.084Z|secretary.rule.result|allowed|unknown|p_dCvH1u6hrKorakfF
307|2026-12-13T05:59:01.031Z|secretary.tracking.remind_owner|failed||p_dCvH1u6hrKorakfF
308|2026-12-13T05:59:32.515Z|chatgpt.tracking.read||unknown|p_dCvH1u6hrKorakfF
309|2026-12-13T05:59:32.516Z|secretary.tracking.read|allowed|unknown|p_dCvH1u6hrKorakfF
310|2026-12-13T05:59:32.516Z|secretary.tracking.read|allowed|unknown|p_dCvH1u6hrKorakfF
311|2026-12-13T05:59:32.516Z|secretary.tracking.read|allowed|unknown|p_dCvH1u6hrKorakfF
312|2026-12-13T05:59:32.517Z|secretary.tracking.read|allowed|unknown|p_dCvH1u6hrKorakfF
313|2026-12-13T05:59:34.758Z|secretary.cross_project.summary|allowed||p_dCvH1u6hrKorakfF
314|2026-12-13T05:59:34.759Z|secretary.cross_project.summary|allowed||p_dCvH1u6hrKorakfF
315|2026-12-13T05:59:34.759Z|secretary.cross_project.summary|allowed||p_dCvH1u6hrKorakfF
316|2026-12-13T05:59:34.762Z|secretary.cross_project.summary|allowed||p_dCvH1u6hrKorakfF
317|2026-12-13T05:59:36.985Z|secretary.coordination.read|allowed||p_dCvH1u6hrKorakfF
318|2026-12-13T05:59:36.985Z|secretary.coordination.read|allowed||p_dCvH1u6hrKorakfF
319|2026-12-13T05:59:36.985Z|secretary.coordination.read|allowed||p_dCvH1u6hrKorakfF
320|2026-12-13T05:59:36.985Z|secretary.coordination.read|allowed||p_dCvH1u6hrKorakfF
321|2026-12-13T05:59:42.652Z|secretary.dispatch.track|allowed||p_dCvH1u6hrKorakfF
322|2026-12-13T05:59:44.523Z|secretary.summary|allowed||p_dCvH1u6hrKorakfF
323|2026-12-13T06:02:03.808Z|secretary.summary|allowed||p_dCvH1u6hrKorakfF
324|2026-12-13T06:03:45.431Z|secretary.delegate|allowed||p_U4q5tV5QHOG3MngY
325|2026-12-13T06:03:45.675Z|secretary.sharing|allowed||p_U4q5tV5QHOG3MngY
326|2026-12-13T06:03:45.924Z|chatgpt.consent|allowed||p_U4q5tV5QHOG3MngY
327|2026-12-13T06:03:46.591Z|secretary.summary|allowed||p_U4q5tV5QHOG3MngY
328|2026-12-13T06:03:46.854Z|secretary.summary|allowed||p_U4q5tV5QHOG3MngY
329|2026-12-13T06:03:46.856Z|secretary.read|allowed||p_U4q5tV5QHOG3MngY
330|2026-12-13T06:03:47.072Z|secretary.cross_project.summary|allowed||p_U4q5tV5QHOG3MngY
331|2026-12-13T06:03:47.072Z|secretary.cross_project.summary|allowed||p_U4q5tV5QHOG3MngY
332|2026-12-13T06:03:47.073Z|secretary.cross_project.summary|allowed||p_U4q5tV5QHOG3MngY
333|2026-12-13T06:03:47.073Z|secretary.cross_project.summary|allowed||p_U4q5tV5QHOG3MngY
334|2026-12-13T06:03:47.759Z|secretary.workflow.read|allowed||p_U4q5tV5QHOG3MngY
335|2026-12-13T06:03:47.910Z|secretary.improvement.suggest|allowed||p_U4q5tV5QHOG3MngY
336|2026-12-13T06:03:47.910Z|secretary.improvement.suggest|allowed||p_U4q5tV5QHOG3MngY
337|2026-12-13T06:03:47.910Z|secretary.improvement.suggest|allowed||p_U4q5tV5QHOG3MngY
338|2026-12-13T06:03:47.911Z|secretary.improvement.suggest|allowed||p_U4q5tV5QHOG3MngY
339|2026-12-13T06:03:48.174Z|secretary.coordination.read|allowed||p_U4q5tV5QHOG3MngY
340|2026-12-13T06:03:48.174Z|secretary.coordination.read|allowed||p_U4q5tV5QHOG3MngY
341|2026-12-13T06:03:48.174Z|secretary.coordination.read|allowed||p_U4q5tV5QHOG3MngY
342|2026-12-13T06:03:48.175Z|secretary.coordination.read|allowed||p_U4q5tV5QHOG3MngY
343|2026-12-13T06:03:48.296Z|secretary.read|allowed||p_U4q5tV5QHOG3MngY
344|2026-12-13T06:03:48.421Z|secretary.dispatch.track|allowed||p_U4q5tV5QHOG3MngY
345|2026-12-13T06:03:48.542Z|chatgpt.disconnect|owner||p_U4q5tV5QHOG3MngY
346|2026-12-13T06:03:48.790Z|chatgpt.consent|allowed||p_U4q5tV5QHOG3MngY
347|2026-12-13T06:03:49.322Z|secretary.summary|allowed||p_U4q5tV5QHOG3MngY
348|2026-12-13T06:03:49.458Z|secretary.summary|allowed||p_U4q5tV5QHOG3MngY
349|2026-12-13T06:03:49.460Z|secretary.read|allowed||p_U4q5tV5QHOG3MngY
350|2026-12-13T06:03:49.617Z|secretary.cross_project.summary|allowed||p_U4q5tV5QHOG3MngY
351|2026-12-13T06:03:49.618Z|secretary.cross_project.summary|allowed||p_U4q5tV5QHOG3MngY
352|2026-12-13T06:03:49.618Z|secretary.cross_project.summary|allowed||p_U4q5tV5QHOG3MngY
353|2026-12-13T06:03:49.618Z|secretary.cross_project.summary|allowed||p_U4q5tV5QHOG3MngY
354|2026-12-13T06:03:50.262Z|secretary.workflow.read|allowed||p_U4q5tV5QHOG3MngY
355|2026-12-13T06:03:50.420Z|secretary.improvement.suggest|allowed||p_U4q5tV5QHOG3MngY
356|2026-12-13T06:03:50.420Z|secretary.improvement.suggest|allowed||p_U4q5tV5QHOG3MngY
357|2026-12-13T06:03:50.420Z|secretary.improvement.suggest|allowed||p_U4q5tV5QHOG3MngY
358|2026-12-13T06:03:50.420Z|secretary.improvement.suggest|allowed||p_U4q5tV5QHOG3MngY
359|2026-12-13T06:03:50.688Z|secretary.coordination.read|allowed||p_U4q5tV5QHOG3MngY
360|2026-12-13T06:03:50.689Z|secretary.coordination.read|allowed||p_U4q5tV5QHOG3MngY
361|2026-12-13T06:03:50.689Z|secretary.coordination.read|allowed||p_U4q5tV5QHOG3MngY
362|2026-12-13T06:03:50.689Z|secretary.coordination.read|allowed||p_U4q5tV5QHOG3MngY
363|2026-12-13T06:03:50.814Z|secretary.read|allowed||p_U4q5tV5QHOG3MngY
364|2026-12-13T06:03:50.938Z|secretary.dispatch.track|allowed||p_U4q5tV5QHOG3MngY
365|2026-12-13T06:03:51.058Z|chatgpt.disconnect|owner||p_U4q5tV5QHOG3MngY
366|2026-12-13T06:04:30.684Z|secretary.rule.pause|allowed||p_dCvH1u6hrKorakfF
367|2026-12-13T06:04:39.747Z|secretary.tracking.stop|allowed||p_dCvH1u6hrKorakfF
368|2026-12-13T06:04:39.747Z|secretary.tracking.stop|allowed||p_dCvH1u6hrKorakfF
369|2026-12-13T06:04:39.747Z|secretary.tracking.stop|allowed||p_dCvH1u6hrKorakfF
370|2026-12-13T06:04:39.747Z|secretary.tracking.stop|allowed||p_dCvH1u6hrKorakfF
```
