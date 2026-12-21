# start-a-timer-from-knoxx-notion-task

Clicking **Track Time** on a task in the **Knoxx** Notion workspace starts a Harvest timer for it. Every entry goes to one fixed project and task, **Knoxx Foods - AI Ops Retainer** / **Build**, and carries a Notion external reference so the entry links back to the page.

It runs one timer per task per day. The `(task, day) → Harvest time entry` mapping lives in Zapier Table `01K5060J1B1FHCJEWVVH597B71` (column `Knoxx Notion Page ID`), so a second click on the same day **restarts** the existing entry instead of opening a duplicate.

This is the Knoxx twin of [`start-a-timer-from-notion-task`](../start-a-timer-from-notion-task/), which does the same for the work.flowers workspace. The two share the Harvest actions and the mapping Table but write different columns.

**Status:** ✅ Enabled, and the Knoxx Tasks button automation posts to the catch URL `https://hooks.zapier.com/hooks/catch/20495893/CoZ537EFlFrXjBVaY/`. Cutover completed 2026-09-30: the classic Zap **(Knoxx) Start a Timer From Linear Description Emoji** is disabled. Despite its name, it was triggered by a Notion button, not by Linear.

## What it does

```mermaid
flowchart TD
    A["Knoxx Notion Tasks DB automation<br/>('Track Time' button clicked)"] --> P{"Empty ping?"}
    P -- yes --> Z0(["skip — empty-payload"])
    P -- no --> Q{"data.id present?"}
    Q -- no --> E(["throw — unrecognized payload"])
    Q -- yes --> B{"Clicked by Dennis?"}
    B -- no --> Z1(["skip — other-user"])
    B -- yes --> C["Resolve today's date<br/>in Asia/Singapore"]
    C --> D["Table lookup:<br/>Date = today AND Knoxx Notion Page ID = this task"]
    D --> F{"Row with a<br/>Time Entry ID?"}
    F -- yes --> G["Harvest: Restart Timer<br/>(ae:595873)"] --> G2{"Harvest says<br/>already running?"}
    G2 -- no --> Z2(["restarted"])
    G2 -- yes --> Z4(["already-running"])
    F -- no --> H["Harvest: Start Timer<br/>(ae:586042)<br/>project 48185265, task 26909407"]
    H --> I["Write mapping row<br/>(Time Entry ID, Date, Knoxx Notion Page ID)"]
    I --> Z3(["started"])
```

## Cost

**Runs:** one per *Track Time* press on a Knoxx task, about 32 a month (BigQuery
`run_task_estimate`, 2026-11-12 to 2026-12-12: 32 runs, 31 tasks).

| Path | Tasks |
|---|---|
| Skip: empty ping, clicked by someone else | 0 |
| Repeat click while today's timer is still running (Harvest refuses; a failed action is free) | 0 |
| Restart today's timer, or start a new one (mapping row is free) | 1 |

So ~1 task per click, ~30 a month.

## Trigger

The trigger is a Webhooks by Zapier Catch Hook (`hook_v2`). A Notion database automation on the Knoxx workspace's **Tasks Database** (data source `3d58094c-3d8a-82fb-9bd8-07fbdf40b4cc`) posts the page when the button is clicked.

The automation must POST to the **catch URL**, which is `trigger.webhook_url` in `zap.json` and gets filled in by the first publish. Do **not** use the `code-substrate-workflows.zapier.com` `trigger_url`, which is Zapier-internal.

The workflow reads four fields from the standard Notion automation payload `{ data: { id, url, properties }, source: { user_id } }`:

- the page id
- the page url
- `Task ID` (a `unique_id` property, rendered `PREFIX-123`)
- `source.user_id`

It makes no Notion API calls, so it needs no Knoxx Notion connection.

## Cutover

1. Merge the PR. The publish pipeline creates the workflow, enables it, and writes the catch URL into `zap.json`.
2. Disable the classic Zap in the Zapier UI.
3. In the Knoxx Notion Tasks Database, repoint the **Track Time** button automation to the new catch URL.
4. Record the date in `zap.json` under `cutover.classic_zap_disabled`.

Between steps 2 and 3, clicks reach neither Zap, so keep the gap short. On cutover day, the first click on a task that the classic Zap already timed today starts a **second** entry instead of restarting the first. That happens because of the date format change described below. It only affects that one day.

## Maintainer notes

- **Only Dennis's clicks count.** Every entry is written against Harvest user `5171104`, so the workflow checks `source.user_id` against Dennis's Notion user id and skips everyone else. Notion user ids are global, so this id is the same one the work.flowers twin uses. It was confirmed in the Knoxx workspace's `/v1/users` list.
- **"Today" is the Singapore day, which changes behaviour from the classic Zap.** The classic Zap formatted the date in UTC, so it booked every timer started before 08:00 SGT to the previous day. This workflow uses a fixed +8 offset, the same as its twin.
- **The Table's `Date` column is pinned to `YYYY-MM-DDT00:00:00Z`, which also changes behaviour from the classic Zap.** The classic Zap wrote a bare date, and Zapier Tables coerces a bare date in the account's timezone. As a result, its 110 Knoxx rows store the previous day at `T16:00:00Z`. Pinning midnight UTC matches the twin and the Linear-era rows. An `exact` search in one form never matches the other form, which is why the cutover-day caveat above exists.
- **Empty pings are skipped. Any other unreadable payload throws.** Those are `{}`, `""`, `null`, and wrapper-only bodies such as `{"querystring":{}}`. A non-empty payload with no `data.id` raises an error, so a Notion payload change shows up as a red run.
- **The Notion icon comes from the permalink's host, not from the icon input.** Harvest ignores `externalReferenceService` and `externalReferenceServiceIconUrl`. It sets the service to the permalink's host and looks up the icon in its own platform registry by that host. The registry knows `www.notion.so` but not `app.notion.com`, which is where Notion page URLs moved in 2026. Entries with an `app.notion.com` link got Harvest's "missing service" image, which shows as a broken icon in the timer widget. `harvestPermalink()` rewrites the link to `www.notion.so`, and those links still open the page. Checked 2026-10-28 against every Notion-linked entry since 2025-06: 98 with `www.notion.so` had the icon, and all 71 with `app.notion.com` had the missing image.
- **The start-timer output contract is inferred.** The Harvest actions are UI-authored custom actions (`ae:` prefix), so their output isn't introspectable. `timeEntryIdFrom()` reads `result.id` first, which is what the classic Zap mapped, then tries a few fallbacks. If none of them match, the run throws with the raw response rather than writing a broken row. The timer keeps running either way.
- **A repeat click on a running timer is a no-op, not a failure.** Harvest answers `can't restart a running timer` when the day's entry is still running. The restart step catches exactly that message and returns `action: "already-running"`; any other Harvest error still fails the run. Added 2026-12-21 after a repeat click on TASK-1304 failed the run (the step retried five times and then errored, though the timer kept running). The fix was first proposed by Zapier's automatic fix agent as an editor draft, then ported here so the repo stays the source of truth.
- **Two clicks within a few seconds can both start a timer.** Each run looks up the Table before the other has written its row, so both miss and both start an entry; Harvest then stops the first when the second starts, leaving a short duplicate. Seen 2026-12-21 (a ~1-minute duplicate, deleted by hand). Left unguarded on purpose: it needs a double click while the first run is still in flight, and closing it fully would take a wait-and-recheck on every start.

## Verified cases

`run-durable` against the live runner on 2026-09-30. None of these reach a write:

| Input | Outcome |
| --- | --- |
| `{}`, `null`, `""`, `{"querystring":{}}` | `{ skipped: "empty-payload" }` |
| `{"foo":1}`, `{"data":{}}`, `{"data":{"id":""}}` | throws `Unrecognized payload (no data.id)` |
| a real-shaped payload with another user's `source.user_id` | `{ skipped: "other-user" }` |

Real clicks have exercised the **start** and **restart** paths since cutover (about 30 a month), and `timeEntryIdFrom()` reads `result.id` as expected. The `already-running` branch matches the exact error a real repeat click got on 2026-12-21 (run `01a2966e-f186-75df-89d6-3a1d2b52edcb`); it has not been run since the fix, because testing it means starting a live timer.
