# Luma manager email → Luma Managed Events Table (+ backfill)

Durable workflow, Gmail trigger **`search`** (`GoogleMailV2CLIAPI@2.14.0`, query
`from:luma-mail.com subject:("Please join me as a host for" OR "is live on Luma")`).

It decides **which Luma events count as Dennis's**. The two Notion SG workflows,
[`luma-hosted-event-to-notion`](../luma-hosted-event-to-notion/) and
[`luma-hosted-guest-to-event-attendance`](../luma-hosted-guest-to-event-attendance/),
skip any event that is not in the **Luma Managed Events** Zapier Table
(`01M4ZRWQAHCB41XGGJ263S9BDH`), and this Zap is the only thing that writes to it.

## Why it exists

Dennis holds an API key for the **Notion Singapore** Luma calendar but isn't one of its managers, so Zapier's built-in Luma app (OAuth) can't see it. The private integration [`work-flowers/zapier-luma-hosted`](https://github.com/work-flowers/zapier-luma-hosted) polls it with the key instead. **Luma's API does not list hidden hosts**: Dennis is a hidden manager of Build Bar, and `event.hosts` shows only the three visible hosts. So the integration can't filter to Dennis's events and emits all of them. The filter is this Table, fed by the two emails Luma sends when someone becomes a manager:

| Email | Sent when | `Source` |
| --- | --- | --- |
| `Please join me as a host for <event>` | Someone adds Dennis as a host or manager (the access is immediate: "You have manage access to this event") | `host-invite` |
| `<event> is live on Luma` | Dennis creates an event | `created` |

Both carry `https://luma.com/event/manage/evt-…`, which is where the event id comes from. The subject has only the name, and names aren't unique.

## The backfill, and why the triggers alone are not enough

An event usually exists, with guests, before Dennis is added as a host. By then the polling triggers have **already delivered** the event and its guests, and the two workflows skipped them as unmanaged. Adding a host need not re-deliver them: Zapier's 2026-10-28 fix to W6ZE93-VMEWP re-fires an id only for a new `updated` value, which is untested on this Luma integration (see `CLAUDE.md`). Without a backfill the event and everyone who registered before the invite would be lost.

So after recording the event, this Zap:

1. Reads the event through the integration's `new_event` trigger, called as a **read action** with `event_ids: [id]` and `lookback_days: 30`. The integration's polling triggers are exposed as `read` actions to `sdk.runAction`. If it isn't on the Notion SG calendar (a host invite from workFlowers', Zapier's or Lenny's calendar), the key can't see it: the row is marked `not-on-calendar` and the run stops.
2. Resolves the two target workflows, and this one, **by name** with `listWorkflows`, refusing on anything but exactly one match. They shipped in the same PR as this Zap, so their ids didn't exist to hardcode.
3. Fires `luma-hosted-event-to-notion` with the event (`source: "backfill"`), then waits 120 s so the Event page exists before any guest looks for it.
4. Reads every guest through `new_or_updated_guest` (same read-action trick) and fires `luma-hosted-guest-to-event-attendance` once per guest who is **not invited-only**, **one at a time, 20 s apart**. Every Attendance create appends to the Event page's two-way relation, and creates that land together drop each other's links. The first backfill, in batches of 10, left only 9 of 23 rows linked. See the guest workflow's README.
5. Fires at most **75 guests per run**. If more are left, it sets `Backfill Status` to `pending: N guests fired, M queued for run K` and fires a **continuation run** of this same workflow carrying the remaining guest ids (see below).
6. When the queue is empty, sets `Backfill Status` to `done: N guests fired, M invited skipped`.

### Long guest lists: batches and continuation runs

**A durable run has a wall-clock limit, and `ctx.wait` counts toward it.** On 2026-11-04 the backfill for *NotionSG SME Series: Is Your Business Finance Ready?* (`evt-9hO0MFRkAd3yKfi`, 101 non-invited guests of 2,367) was stopped with `wall_clock_limit_exceeded` after 41m48s, having fired 98 guests. Zapier said "Retrying this run will not help", and it couldn't: the row stayed `pending`, so a re-run would start again from guest 0 and die at the same point. Zapier also sent a *Needs review* email offering an AI-diagnosed fix in its editor. Don't accept those here, because an editor draft blocks the repo's publish pipeline.

So each run now fires at most `GUEST_BATCH_SIZE` (75) guests, about 27 minutes of spacing plus the 2-minute event head start, and hands the rest on. It calls `triggerWorkflow` on itself with:

```json
{ "luma_backfill_continuation": {
    "event_id": "evt-…", "row_id": "<Table record id>",
    "guest_ids": ["gst-…", "…"], "fired_before": 75, "invited_skipped": 2266, "hop": 1 } }
```

A continuation run waits 20 s to keep the spacing across the hand-off. It re-reads the event's guests and picks the queued ones by bare `guest_id`. The composite `id` (`gst-…_approved_none`) embeds the approval status and can change between runs. Then it does the same batch-or-hand-on step. The event is not re-fired. A queued guest no longer on the event is logged and dropped. The chain terminates because every hop takes at least one guest off a finite queue, and it **throws** past 40 hops (3,000 guests). A malformed continuation payload also throws, never skips.

The `pending:` prefix is deliberate. If a new manager email for the same event arrives mid-chain, it restarts the backfill from guest 0. That only repeats work, because both targets upsert.

`npm test` (offline, Node ≥ 23) drives the whole workflow body against a fake Table, Luma read and `triggerWorkflow`. It covers the 101-guest case split 75 + 26, a 3-run chain that fires every guest exactly once, the hop cap, vanished guests, malformed continuations and empty pings. `npm run build` type-checks.

`sdk.triggerWorkflow` is **not** subject to the trigger dedupe: two fires with the same top-level `id` both ran (verified 2026-10-15 on a probe). Both targets are idempotent upserts, so a guest that both the backfill and the live trigger deliver ends up in the same records. The one exception is a narrow race that could produce a second Attendance row if both runs land at the same moment (see "Concurrency" in the shared rules).

A second email for an already-recorded event (a re-invite, or an invite followed by "is live") is a no-op once its row says `done…` or `not-on-calendar`. A row still `pending` (a run that died mid-backfill) is retried.

```mermaid
flowchart TD
    A["Gmail: new email matching<br/>from:luma-mail.com, host-invite / is-live subject"] --> B{"parseManagerEmail"}
    B -->|"empty payload"| S0["Skip (log)"]
    B -->|"not Luma / other Luma subject"| S1["Skip (log)"]
    B -->|"manager subject but no evt- link"| X["Throw: Luma changed the email"]
    B -->|"evt-… + name + source"| C{"Row in Luma Managed Events?"}
    C -->|"done / not-on-calendar"| S2["No-op (already recorded)"]
    C -->|"missing"| D["Create row<br/>Backfill Status = pending"]
    C -->|"pending"| E
    D --> E["read new_event (event_ids=[id])<br/>via luma_notionsg"]
    E -->|"no item"| F["Backfill Status = not-on-calendar"]
    E -->|"event"| G["Resolve workflow ids by name<br/>(exactly one each, else throw)"]
    G --> H["triggerWorkflow → luma-hosted-event-to-notion"]
    H --> W["wait 120 s"]
    W --> I["read new_or_updated_guest (event_ids=[id])<br/>keep non-invited or checked-in"]
    I --> J["triggerWorkflow → luma-hosted-guest-to-event-attendance<br/>one guest at a time, 20 s apart, max 75 per run"]
    J -->|"queue empty"| K["Backfill Status = done: N fired, M invited skipped"]
    J -->|"guests left"| P["Backfill Status = pending: N fired, M queued<br/>triggerWorkflow → this workflow<br/>{luma_backfill_continuation: remaining gst- ids}"]
    P -.->|"next run"| CR{"continuation payload"}
    CR -->|"malformed or hop > 40"| X2["Throw"]
    CR -->|"valid"| CW["wait 20 s, re-read guests,<br/>pick queued ids"]
    CW --> J
```

## Cost

**Runs:** none in the 30 days to 2026-12-12 (BigQuery `run_task_estimate`); one per Luma
host-invite or "is live" email, so a few a year. **Thin data:** the paths below are from
the code.

| Path | Tasks |
|---|---|
| Skip: empty ping, not a manager email, row already `done` or `not-on-calendar` | 0 |
| Event not on the Notion SG calendar | 1 (event read) |
| Backfill, first run | 1 (event read) + 1 (guest read) + 1 per `triggerWorkflow` fire (event, then each non-invited guest, max 75) |
| Continuation run | 1 (guest re-read) + 1 per guest fired, +1 to hand on |

Zapier hasn't said whether `triggerWorkflow` is billed, so it is counted at 1 task here
(shared rules). **Most of a backfill's cost lands in the target Zaps:** each fired guest is
a [`luma-hosted-guest-to-event-attendance`](../luma-hosted-guest-to-event-attendance/) run at
~5 to 15 tasks, so a 100-guest event costs on the order of 1,000 tasks in all. Table reads
and writes are free.

## Verified (2026-10-15)

- **Parser**, against both real emails: Build Bar's host invite (`evt-WCXl3pOH3lRap1F`, `host-invite`) and *Automate your RevOps stack … is live on Luma* (`evt-ZFL2K9KLnSSXa1V`, `created`). An "Update for …" Luma email and a non-Luma sender skip. A manager subject with no manage link, and every required malformed shape, throw.
- **Read actions**: `new_event` with `event_ids` returns the one event, and `new_or_updated_guest` with `event_ids` returns all 254 Build Bar guests (live, read-only).
- **`triggerWorkflow`** into a polling-trigger durable works, and is not deduped on a repeated top-level `id`.
- **Not run end-to-end before merge**: it resolves its targets by name, and they don't exist until this PR publishes them. The first real run is the Build Bar backfill below.

## Seeded rows

The Table was created 2026-10-15 and seeded by hand with the one managed Notion SG event whose email predates this Zap:

| Luma Event ID | Event | Source | Backfill Status |
| --- | --- | --- | --- |
| `evt-WCXl3pOH3lRap1F` | Notion Build Bar Singapore | host-invite (2026-10-08) | `pending` |

**After merge, run its backfill once.** Fire this Zap with that Gmail message as input. Every write is an idempotent upsert, and the Event page plus one guest already exist from pre-merge testing.

```bash
zapier-sdk run-action gmail search message --connection 02dc1dc2-a395-8c45-8534-f6372752bb8c \
  --inputs '{"query":"from:luma-mail.com subject:\"Please join me as a host for Notion Build Bar Singapore\""}' --json \
  | jq -c '.data[0]' > /tmp/buildbar-email.json
zapier-sdk --stability experimental trigger-workflow <workflow_id> --input "$(cat /tmp/buildbar-email.json)" --json
```

## First-enable behaviour

Measured 2026-10-15. A private, log-only probe durable bound to `new_or_updated_guest` for Build Bar, which had 254 existing guests, was published at 12:28 UTC. Over the next hour it had **zero** trigger-delivered runs: **enabling the trigger does not replay existing items**, so the first poll seeds the dedupe silently, like a classic Zap. The live `luma-hosted-guest-to-event-attendance` also replayed nothing on enable.

**The trigger does fire on a real change.** At 13:13 UTC a new `pending_approval` registration on another Notion SG event (`evt-wuVfDROUqjtGCQB`) reached the live guest Zap as a `live` run with the versioned id `gst-…_pending_approval_none`, and was correctly skipped as `not-managed`. The probe was deleted afterwards.

Two consequences:
- **No need to park these Zaps disabled.** Enabling them neither replays the calendar's guests nor costs a run per existing guest. They publish enabled (`enable_on_publish: true`).
- **Old manager emails are not replayed either** (the Gmail trigger seeds the same way), which is why the Build Bar row above has to be backfilled by hand.

## Connections

| Alias | Connection | Used for |
| --- | --- | --- |
| *(trigger)* | Gmail `dennis@work.flowers` `02a57b11-…` | Polling the inbox |
| `luma_notionsg` | `Notion Singapore Community` `029a1f8f-fac5-8bc2-a786-741a6593d8e2` (App247901) | The two read actions in the backfill |

`listWorkflows` and `triggerWorkflow` run on the durable's ambient account credentials (`@zapier/zapier-sdk/experimental`), as in `zapier-error-email-to-triage`.

## Before touching it

- The workflow **names** `luma-hosted-event-to-notion`, `luma-hosted-guest-to-event-attendance` and `luma-manager-email-to-table` (its own, for continuation runs) are load-bearing: renaming any of them breaks the backfill (it throws, so the failure is loud).
- Keep `GUEST_BATCH_SIZE` × ~21 s well under the run's wall-clock limit (about 40 minutes, measured 2026-11-04), together with the 120 s event head start. Raising `GUEST_SPACING_SECONDS` means lowering the batch size. Once both ids are stable they can be pinned in place of the name lookup.
- `isBackfillGuest` mirrors `isInvitedOnly` in the guest workflow. Keep them in step; the tests assert that they select the same 23 of 254 real guests.
