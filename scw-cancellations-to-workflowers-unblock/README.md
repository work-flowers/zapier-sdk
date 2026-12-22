# scw-cancellations-to-workflowers-unblock

> **Disabled 2026-12-22**, together with the other three calendar-blocking Zaps. The SCW engagement ends 2026-12-31 and few new meetings are expected before then. Mirrors already on the calendars stay, but later moves, renames and cancellations no longer reach them. Re-enable with `enable-workflow 01a0558a-54c3-70f6-937a-b4957e6ea784`.

Deletion propagation for the two-way calendar-blocking pair. Triggers on **`event_cancelled`** for `dchiuten@securecodewarrior.com`, looks the cancelled event up in the shared **GCal Sync Map** Table (`01M13QPJ5GRJV33096MBNSN1Q5`), deletes its full-title mirror on `dennis@work.flowers`, and marks the row `deleted`. Creates and updates stay with [`scw-events-to-workflowers-block`](../scw-events-to-workflowers-block/); this Zap does nothing else.

## Why this exists

The main pair's `event_updated` trigger runs with `expand_recurring: true` — and in that mode **Zapier silently drops cancellations**. Proven 2026-08-31: [`gcal-event-updated-to-meeting-note`](../gcal-event-updated-to-meeting-note/) (identical trigger, `expand_recurring: false`, same account) had 13 cancelled tombstones in its last 100 runs, while the blocking Zap had **0 in 100** — and a deleted 9 AM work.flowers event left its SCW Busy block standing. The original trigger notes bet the other way based on the meeting-note Zap's behaviour; `expand_recurring` turned out to be the deciding difference. `event_cancelled` is the documented fallback, now implemented per direction. Its payload carries per-occurrence ids (`<seriesId>_<originalStartUTC>` for recurring instances), matching the map's keying.

```mermaid
flowchart TD
    T[Trigger: event_cancelled on\ndchiuten@securecodewarrior.com] --> G0{has event id?}
    G0 -- no --> S0[skip]
    G0 --> G1{{Table: id found as\nMirror Event ID?}}
    G1 -- yes --> S1[skip: created-by-sync\nour own deletion echoing back]
    G1 -- no --> L{{Table: mapping row for\nid + scw_to_wf?}}
    L -- none --> S2[skip: never-mirrored]
    L -- "Status != active" --> S3[skip: already-unmirrored]
    L -- active --> D[delete_event mirror on\ndennis@work.flowers\n'not found' caught as already-gone] --> R[(row: Status=deleted)]
```

## Cost

**Runs:** about 35 a month (BigQuery `run_task_estimate`, 2026-11-12 to 2026-12-12:
34 runs, 2 tasks).

| Path | Tasks |
|---|---|
| Skip: no event id, created-by-sync echo, never mirrored, already unmirrored | 0 |
| Real unblock (`delete_event` on work.flowers) | 1 |

So about 2 tasks a month; 32 of the 34 runs were free skips. Due to be retired after the
SCW engagement ends on 2026-12-31.

## Maintainer notes

- **A truncated series never reaches this trigger either.** A "this and following" edit puts an `UNTIL` on the old series; Google emits a cancelled tombstone only for occurrences that had been individually edited, and the plain instances simply vanish (proven 2026-09-08: the AI COE Weekly Long Sync reschedule delivered one tombstone out of five). The orphaned mirrors are removed by [`gcal-block-sweep`](../gcal-block-sweep/)'s daily reconcile pass, not by this Zap.
- **Loop guard**: deleting a mirror fires `event_cancelled` on the mirror's own calendar — for this trigger's calendar, that's the reverse direction's Busy blocks being deleted. The `Mirror Event ID` table lookup (free) swallows those echoes.
- Task cost: 0 for every skip path; 1 `delete_event` per real unblock. `never-mirrored` is the overwhelmingly common outcome (all-day, Free, declined, beyond-horizon, or pre-cutover events).
- The `event_updated` Zaps keep their own cancel branch as a belt — harmless if a tombstone ever does arrive there.

## Verified cases (run-durable, 2026-08-31, pre-publish)

| Case | Result |
| --- | --- |
| Unknown event id | `skipped: never-mirrored` |
| Id that is a known Mirror Event ID | `skipped: created-by-sync` |
| Active row, mirror already gone | delete caught as already-gone, row marked `deleted` |
