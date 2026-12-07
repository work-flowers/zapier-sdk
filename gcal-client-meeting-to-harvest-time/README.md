# gcal-client-meeting-to-harvest-time

When a meeting on `dennis@work.flowers` ends, this Zap logs it as a Harvest time entry if one of the guests works for a Harvest client. The entry is filed on that client's active project under the **Advisory** task. Its notes are the event title and its hours are the event's duration, the same as an entry made with Harvest's own "import from calendar".

**Status:** ✅ Enabled 2026-10-26 (shipped parked, then enabled by hand). Client meetings are no longer imported by hand in Harvest: a manual import after the Zap has logged a meeting creates a duplicate.

## What it does

```mermaid
flowchart TD
    A["Google Calendar: Event Ended<br/>(polling, dennis@work.flowers)"] --> B{"Readable event?"}
    B -- no --> E(["throw: unrecognized payload"])
    B -- yes --> C{"Cancelled, all-day, not a normal event,<br/>or declined by me?"}
    C -- yes --> S1(["skip"])
    C -- no --> D["Guest domains<br/>(not me, not work.flowers, not declined)"]
    D --> F["Table: Company IDs rows<br/>with a Harvest Client ID"]
    F --> G{"Clients matched<br/>by domain?"}
    G -- none --> S2(["skip: no-client-guests"])
    G -- several --> E2(["throw: log it by hand"])
    G -- one --> P["Table: Harvest Projects (New)<br/>active rows for the client"]
    P --> Q{"Exactly one?"}
    Q -- yes --> T["Target: that project,<br/>Advisory task id"]
    Q -- no --> H["Harvest: client's active projects"]
    H --> I{"How many?"}
    I -- none --> S3(["skip: former client"])
    I -- several --> E3(["throw: log it by hand"])
    I -- one --> T
    T --> J["One step: read the project's entries for that day;<br/>match external ref = event id, or same title"]
    J -- found --> S4(["skip: already-logged"])
    J -- "not found" --> K["Harvest: create time entry<br/>(external_reference = event)"]
    K -- created --> Z(["logged"])
    K -- "4xx refused" --> R["Harvest: active projects +<br/>Advisory task by name"]
    R -- "differs from what we tried" --> J2["Same step again on the<br/>refreshed project/task"] --> Z
    R -- "same / no project / no task" --> E4(["skip or throw with Harvest's message"])
```

## Trigger

The trigger is Google Calendar `event_ended_v2` (`GoogleCalendarCLIAPI@1.16.0`) on the `dennis@work.flowers` calendar. It fires once per event instance. Each instance of a recurring meeting has its own id, so the durable polling-dedupe bug described in `CLAUDE.md` does not affect it: an ended event is never "updated". Zapier adds `duration_minutes` to the event, which is what the hours come from.

## How a meeting is matched to a client

The Zap reuses the **Company IDs** Zapier Table (`01JM8PH8YM93A482M8BFZ6WKW6`), which [`notion-companies-to-zapier-table`](../notion-companies-to-zapier-table/) mirrors from Notion Companies. A row with a **Harvest Client ID** counts as a client, and its **Domain** decides who belongs to it. A guest at `sai@knoxxfoods.com` matches the row whose Domain is `https://knoxxfoods.com`, and so do subdomains. To make a client's meetings log, set the Website and Harvest Client ID on the company in Notion. There is nothing to maintain in this repo.

Guests on a personal address (gmail.com and the like) never match, so a client contact who joins from a personal address does not make a meeting loggable.

The project is the client's single **active** Harvest project and the task is `Advisory`, copying how calendar imports were filed by hand on 2026-10-26.

**Both are cached, so a normal run makes no lookup calls (since 2026-12-07):**

- **Project:** read from the **Harvest Projects (New)** Zapier Table (`01K8A2KV9X1W95GAB6Y69D7G4C`), which already holds `project_id`, `client_id` and `is_active` for every Harvest project. Three enabled Zaps keep it current, so this Zap writes nothing to it: [`harvest-new-project-to-zapier-table`](../harvest-new-project-to-zapier-table/) adds a row for each new project, [`harvest-project-status-to-zapier-table`](../harvest-project-status-to-zapier-table/) flips `is_active`, and [`notion-project-to-harvest-client-project`](../notion-project-to-harvest-client-project/) writes the row when it creates a project. Exactly one active row with a numeric `project_id` for the client is used as is. No row, or several, falls back to Harvest's live list, which behaves as before (none skips, several throws). Rows whose `project_id` is a Notion code such as `WF-20` are ignored.
- **Task:** Harvest tasks are account-wide and only assigned to projects, so Advisory has one id (`25349639`) everywhere. It is a constant in `workflow.ts`.
- **When the cache is wrong, Harvest says so.** A stale row (an archived project still marked active, or Advisory missing from the project) makes Harvest refuse the entry with a 4xx, which writes nothing. The Zap then re-reads the active projects and the Advisory task by name, and retries once if they differ from what it tried. If they don't differ, the run fails with Harvest's own message.

The Table's `is_active` is not perfect: a project re-activated after a deactivation is never seen by the status Zap (see its README), and a few older rows were never corrected. The fallbacks above make that cost a few extra calls, not a wrong entry, with one exception: if the Table shows one active project while Harvest has two (the second missing from the Table), the meeting is filed on the Table's project instead of throwing "log it by hand".

## Dedupe

Harvest's calendar import keeps **no** link to the event: `external_reference` is `null` on those entries, and only the title survives as `notes`. So the create step first reads the target project's entries for the meeting's day (one call) and looks for either of:

1. **An entry whose `external_reference.id` is this event's id.** The Zap writes that id on every entry it creates, along with the series id as `group_id` and the event link as `permalink`. This catches replays.
2. **An entry whose notes equal the event title** (case-insensitive). This catches a meeting you already imported by hand.

The read and the POST share one `ctx.step`, so a step retry after an ambiguous failure re-reads before posting and cannot log the meeting twice. Until 2026-12-07 the reference check was a separate account-wide lookup, repeated inside the create step, which cost two extra calls per meeting. The narrower read misses only an entry this Zap made on a different project or day, which Harvest would not count as a duplicate anyway.

The reverse case is not covered. If the Zap logs a meeting and you then import the same meeting through the Harvest UI, you get two entries. Stop importing client meetings by hand.

## Maintainer notes

- **All Harvest calls go through `sdk.fetch` to the v2 API**, using the `harvest_wf` connection. The Zapier Harvest app's *Create Time Entry* action cannot set `external_reference`, and dedupe depends on it.
- **A 4xx from Harvest on create fails the run immediately** with Harvest's message. It is returned out of the step rather than thrown inside it, so the step does not retry three times and hide the message.
- **The billable flag comes from the task assignment.** Advisory is non-billable on the Knoxx and SCW retainers today.
- **Step ids:** `log-time-entry` and `log-time-entry-refreshed` are created inside `logOnce(ctx, stepId, …)`, because the publish analyzer only accepts literal step ids in the workflow body itself.
- **Throws are deliberate.** Several clients in one meeting, several active projects, or a project without an Advisory task are all cases where a person should decide. A former client with no active project is skipped instead, because meeting them is not billable work.

## Cost

About 3 logged meetings per weekday (BigQuery run history, Dec 2-7 2026), so roughly 60 a month, plus many more runs that skip.

| Path | Paid calls (tasks) |
| --- | --- |
| Skipped before Harvest (internal, declined, no client guest) | 0 (Table reads are free) |
| Logged or already logged, Table hit | 2: day read + POST (1 if already logged) |
| Logged, Table miss (no or several active rows) | 3: + active projects |
| Harvest refuses, retried on a refreshed target | + 2 (projects, task assignments) + 2 (day read, POST) |

Before 2026-12-07 a logged meeting cost 6 calls (projects, task assignments, reference lookup, day read, reference re-check, POST), so this saves about 4 tasks per meeting, about 12 per busy weekday.

## Verified cases

These ran through `run-durable` against the live runner on 2026-10-26. None of them wrote anything.

| Input | Outcome |
| --- | --- |
| Real "IT & Data Team - Weekly Sync" payload (Knoxx guests), already imported by hand | `skipped: already-logged` via `same-title-same-day`, matched to entry `3035265920` |
| Same event with only a gmail.com guest | `skipped: no-client-guests` |
| Same event with my attendance declined | `skipped: declined` |
| `{"foo":1}` | throws `Unrecognized Google Calendar event payload` |

**`external_reference` was probed directly on 2026-10-26** through the `harvest_wf` connection. A `POST /v2/time_entries` carrying the same body shape returned `201`, and Harvest stored the reference. It also set `service: "www.google.com"`, so the entry shows a Google icon that links to the event. `GET /v2/time_entries?external_reference_id=<id>` found exactly that entry, and an unknown id returns nothing. The probe entry was deleted straight away.

## Not yet verified

The 2026-12-07 rewrite (Table cache, merged dedupe-and-create step) has been type-checked and its pure helpers tested against the live Table's rows, but has not run end to end: the first client meeting after the merge exercises it.

Earlier:

The workflow's own **create** step has not run end to end, because that writes a real entry. The first client meeting that ends after the Zap is enabled will exercise it.
