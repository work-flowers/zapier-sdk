# workflowers-cancellations-to-scw-unblock

> **Disabled 2026-12-22**, together with the other three calendar-blocking Zaps. The SCW engagement ends 2026-12-31 and few new meetings are expected before then. Mirrors already on the calendars stay, but later moves, renames and cancellations no longer reach them. Re-enable with `enable-workflow 01a0558a-8cca-7df3-af2b-bdb2b2dcf323`.

Deletion propagation for the two-way calendar-blocking pair. Triggers on **`event_cancelled`** for `dennis@work.flowers`, looks the cancelled event up in the shared **GCal Sync Map** Table (`01M13QPJ5GRJV33096MBNSN1Q5`), deletes its private Busy block on `dchiuten@securecodewarrior.com`, and marks the row `deleted`. Creates and updates stay with [`workflowers-events-to-scw-busy`](../workflowers-events-to-scw-busy/); this Zap does nothing else.

## Why this exists

See [`scw-cancellations-to-workflowers-unblock`](../scw-cancellations-to-workflowers-unblock/) for the full account: `event_updated` with `expand_recurring: true` silently drops cancellations (0 tombstones in 100 runs vs 13/100 on the `expand_recurring: false` meeting-note Zap). The motivating incident was on **this** direction — a work.flowers event deleted on 2026-08-31 ("9 AM discovery call") left its SCW Busy block standing until the main Zap's cancel path was hand-triggered. The `event_cancelled` probe that confirmed the fix contained that exact event.

```mermaid
flowchart TD
    T[Trigger: event_cancelled on\ndennis@work.flowers] --> G0{has event id?}
    G0 -- no --> S0[skip]
    G0 --> G1{{Table: id found as\nMirror Event ID?}}
    G1 -- yes --> S1[skip: created-by-sync\nour own deletion echoing back]
    G1 -- no --> L{{Table: mapping row for\nid + wf_to_scw?}}
    L -- none --> S2[skip: never-mirrored]
    L -- "Status != active" --> S3[skip: already-unmirrored]
    L -- active --> D[delete_event Busy block on\ndchiuten@securecodewarrior.com\n'not found' caught as already-gone] --> R[(row: Status=deleted)]
```

## Cost

**Runs:** about 70 a month (BigQuery `run_task_estimate`, 2026-11-12 to 2026-12-12:
68 runs, 16 tasks).

| Path | Tasks |
|---|---|
| Skip: no event id, created-by-sync echo, never mirrored, already unmirrored | 0 |
| Real unblock (`delete_event` on the SCW calendar) | 1 |

So about 16 tasks a month: 52 of the 68 runs were free skips and 16 deleted a Busy block.
Due to be retired after the SCW engagement ends on 2026-12-31.

## Maintainer notes

- **Loop guard**: deleting a mirror fires `event_cancelled` on the mirror's own calendar — for this trigger's calendar, that's the full-title mirrors from the SCW direction being deleted. The `Mirror Event ID` table lookup (free) swallows those echoes.
- Task cost: 0 for every skip path; 1 `delete_event` per real unblock.
- The `event_updated` Zaps keep their own cancel branch as a belt — harmless if a tombstone ever does arrive there.

## Verified cases (run-durable, 2026-08-31, pre-publish)

Same three-path matrix as the sibling (never-mirrored skip, created-by-sync skip, active-row delete with already-gone catch) — run against the shared source before the per-direction constants were split; the sibling's table records the results.
