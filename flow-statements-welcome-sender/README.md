# flow-statements-welcome-sender

Daily sender for the **Flow Statements welcome sequence**: a welcome email plus four refreshed evergreen posts, sent to each new subscriber over about a month. Buttondown is on the Basic plan, which has no Automations (`/v1/automations` returns a permission error), so the sequence runs as two Zaps. Buttondown still does all the sending, so its unsubscribe link and suppression rules apply to every email.

- [`flow-statements-welcome-enrol`](../flow-statements-welcome-enrol/) adds a row to the **Welcome Sequence** Table when a subscriber confirms, and sends the welcome email (step 1) straight away.
- This Zap works through that Table once a day, at 9:00 AM, and sends whatever is due: steps 2–5, plus any welcome that failed to send at enrolment.

**Status: enabled 2026-10-24.** All five emails exist in Buttondown (created 2026-10-24) and their ids are in `SEQUENCE`.

## The sequence

| Step | Days after `confirmed_at` | Email | Buttondown id |
| --- | --- | --- | --- |
| 1 | 0 | [Welcome to Flow Statements](emails/01-welcome.md) (new) | `em_7xspe63xkp8qf9cx6tzeyg776c` |
| 2 | 4 | [Five practical WhatsApp automations for small teams](emails/02-whatsapp-automations.md) (refreshed from `em_2ps5r1kk548bvryp1d9dyq560w`) | `em_7n1k088fjy8vjvn8e97ce8f8kw` |
| 3 | 11 | [Why Notion Workers + Dashboards are my New BI Stack](emails/03-notion-workers-bi-stack.md) (from `em_4tsdpj2bjq8xh9tmzma3tnr26m`) | `em_0pyqbbr72298jry887gskf5a1e` |
| 4 | 18 | [How Knoxx Foods Built the Operational Foundations for AI](emails/04-knoxx-foods.md) (from `em_6kppy625nv8cp8nzan86h4fyq2`) | `em_6dtst7n8pp887rwpz2bpy7s1vb` |
| 5 | 25 | [AI Is Writing Faster Than We Can Read](emails/05-ai-writing-faster.md) (from `em_32ng61zqng88na5dmfxe0nhf90`) | `em_0h0nzs4vft99ttxaffpq3s75xk` |

The copy for each email is in [`emails/`](emails/), one Markdown file per step with its subject in the front matter. Buttondown holds the live copy: edit an email there with `PATCH /v1/emails/{id}` (an `imported` email stays editable after it has been sent) and keep the file in step. "I'm Not Vibe-Coding the Next Salesforce" was in the original plan and was dropped on 2026-10-24.

The step map is the `SEQUENCE` constant in `workflow.ts`. **Never point a step at an original sent issue**, even though the endpoint would accept one. Each step needs its own new email, with refreshed copy, a 2–3 line intro and the full body. Each must be created in this order:

1. `POST /v1/emails` with `"status": "draft"`, set explicitly. Never rely on the default status.
2. `PATCH` it to `"status": "imported"`, `"archival_mode": "disabled"`, `"email_type": "private"`.

The send endpoint rejects drafts ("You can't programmatically send emails with status 'draft'"). An `imported` email is never sent to the list, and its body can still be edited with `PATCH` after it has gone out.

## Trigger

**Schedule by Zapier** `everyDay` at 9:00 AM account time (Asia/Singapore), weekends included. The tick payload is ignored, and the clock is read in a step.

It was `everyHour` until 2026-10-31, when Next Gen Zap billing (from 2026-12-01) was going to charge at least 1 task per run, so hourly would have been ~720 tasks a month, nearly all of them runs with nothing due. On 2026-11-12 Zapier dropped the planned 1-task floor (per a Zapier PM in the NoCodeOps Discord, not yet on the pricing page): a run that exits without running an app action is free. An idle run here only reads the Table, so hourly would now be free too. **It stays daily anyway (reviewed 2026-11-12):** the steps are days apart, enrol already sends the welcome at once, and 9 AM is a sensible time for an email to land. The steps are days apart, so each now goes out at the first 9 AM run after it falls due, up to a day later than before. The welcome alone couldn't wait that long, so enrol sends it.

Manual runs (`trigger-workflow <id> --input '…'`) take:

| Input | Effect |
| --- | --- |
| `"dryRun": true` | list what is due and what would happen, write nothing |
| `"only_email": "<address>"` | handle that one row only |
| `"now": "<RFC 3339>"` | treat that instant as the current time, to walk a test row through the sequence without waiting days |

## What it does

```mermaid
flowchart TD
  A[Schedule: every day, 9:00 AM] --> B["Table: status=active rows with next_send_at <= now, oldest first, max 50"]
  B --> C[For each row]
  C --> D[Buttondown: GET subscriber]
  D -- "type not regular / 404" --> STOP["row: status stopped + stop_reason"]
  D -- GET failed --> FAIL
  D -- regular --> E{last_sent_step >= next_step?}
  E -- yes --> ADV
  E -- no --> F["Buttondown: POST /subscribers/{id}/emails/{email_id}"]
  F -- "200, or 400 EMAIL_ALREADY_SENT" --> ADV["row: last_sent_step = step; next_step + 1, next_send_at = confirmed_at + offset (≥ 2 days from now); or status completed after the last step"]
  F -- other error / no email id --> FAIL["row: fail_count + 1, last_error"]
  FAIL -- "fail_count reaches 3" --> PAUSE["row: status paused; run throws (Zapier error alert)"]
```

- **Offsets are relative to `confirmed_at`**, so a late run doesn't push every later email back. Changing an offset in `SEQUENCE` reschedules everyone still waiting on that step.
- **Catch-up spacing.** A subscriber who fell behind (because the Zap was off, or because sends kept failing) gets their overdue steps at least **2 days apart** (`MIN_GAP_MS`), not one an hour. The scheduled gaps are all 4 days or more, so this only applies when catching up.
- **Repeat sends are impossible.** Buttondown answers a second send of one email to one subscriber with `400 {"detail":"EMAIL_ALREADY_SENT"}` (found during testing). `isAlreadySent` reads that exact error as success. If a send lands but the row update after it fails, the next run gets this answer and advances the row instead of failing three times. The `last_sent_step` guard covers the same case without making the call.
- **Failures are counted, not thrown.** Each per-row step returns its error instead of throwing, so one bad row can't exhaust a step's retries and stop every other row from sending. The row stays on its step and the next daily run retries it. On the **3rd consecutive failure** the row is set to `paused` and the run throws once, which raises Zapier's error alert (the repo's throw posture). Because the row is paused, the alert doesn't repeat every day. To resume a row, set `status` back to `active` (and clear `fail_count`, or the next failure re-pauses it immediately).
- **Unsubscribes stop the sequence.** The subscriber is re-fetched before every send. Any `type` other than `regular` (or a 404) stops the row with a `stop_reason`.

## Cost

**Runs:** one a day, about 30 a month (BigQuery `run_task_estimate`, 2026-11-12 to
2026-12-12: 30 runs, 10 tasks).

| Path | Tasks |
|---|---|
| Nothing due (free Table read) | 0 |
| Per due row: GET subscriber, send the step's email | 2 |
| Per due row that stops (unsubscribed or not `regular`) | 1 |

25 of the 30 days had nothing due; 5 sent one email each. Each subscriber costs about 8
tasks over the sequence here (steps 2–5), plus 1 at enrolment.

## Operating the Table

Table `01M5M4KH7C1KCFD3CDRSAF46XA` (**Welcome Sequence**), one row per subscriber:

| Column | Meaning |
| --- | --- |
| `email` | lowercased; the upsert key |
| `subscriber_id` | Buttondown `sub_…` id, used for every API call |
| `confirmed_at` | when enrol saw the confirmation; the anchor for all offsets |
| `next_step` / `next_send_at` | what goes out next, and when |
| `last_sent_step` / `last_sent_at` | idempotency guard and audit |
| `status` | `active` · `completed` · `stopped` · `paused` |
| `stop_reason`, `fail_count`, `last_error` | why a row stopped or paused |

- **Pause someone:** set `status` to `paused`. **Skip a step:** bump `next_step` (and `next_send_at` if they should get it now). **Stop:** `stopped`.
- **Backfill existing subscribers:** add rows (`next_step` 1, `next_send_at` and `confirmed_at` set to when they should start, `status` active, `last_sent_step` 0). Nothing else is needed. Existing subscribers are not backfilled for now.

## Going live

1. ~~Create the five `imported` emails and put their ids into `SEQUENCE`.~~ Done 2026-10-24.
2. Optionally walk a test row through the real emails with `only_email` + `now`. Each email can only be sent to one subscriber once, so use an address that hasn't had it.
3. ~~`enable-workflow` on this Zap, then on `flow-statements-welcome-enrol`.~~ Done 2026-10-24.

## Testing (2026-10-23, `run-durable`, live Table and Buttondown)

The tests ran on the original six-step plan, against a copy of the workflow whose `SEQUENCE` pointed at two private `[TEST]` emails, with step 3 left `null`. They used a test row for dennis@work.flowers.

| Case | Result |
| --- | --- |
| `dryRun` | `would-send` step 1, nothing written |
| step 1, fresh `imported` email | sent (200), row → step 2, due `confirmed_at` + 4d |
| run again straight away | 0 due |
| `now` = +4d1h, email already sent to Dennis | `EMAIL_ALREADY_SENT` read as sent, row → step 3 |
| `now` = +11d1h, step 3 has no id | `failed`, `fail_count` 1, run stays green |
| 3 consecutive failures (before the fix, `EMAIL_ALREADY_SENT` counted as failure) | row `paused`, run threw once |
| step 5 at +31.5d | sent; step 6 due +33.5d (2-day catch-up gap, not +32d) |
| step 6 | `completed` |
| `last_sent_step` ≥ `next_step` | `repaired`: advanced without sending |
| row with a nonexistent `subscriber_id` | `stopped`, `subscriber type missing` |

Both test rows were deleted afterwards. The two `[TEST]` emails (`em_7mpx0k3aqe8rcvgcfr191kfz1v`, `em_7mn8mbfedm8vbsvgwtvxe8kh5r`) are still in Buttondown, waiting for the open checks below.

## Open questions from the build handoff

- Whether per-subscriber sends of `imported` emails record opens and clicks anywhere. Analytics read `null` straight after the send.
- `secondary_id` read `19` straight after each `PATCH` to `imported` (on all five sequence emails on 2026-10-24 too), then `null` on read-back. Still to confirm: that sequence emails don't consume issue numbers for regular sends.
- Delete the `[TEST]` emails once both are settled.

## Maintenance notes

- **Cost:** an idle run costs nothing (the Table read is free, and Zapier dropped the planned 1-task floor on 2026-11-12). Each row handled costs two `sdk.fetch` tasks (the subscriber GET and the send). Steps 2–5 come to 8 tasks per subscriber here, plus 1 for the welcome in enrol.
- **Concurrency:** runs are daily and short, and enrol can send a welcome at the same moment. Two overlapping runs could both pick up a row, but the second send would get `EMAIL_ALREADY_SENT`, so no one gets an email twice. The same holds if this run picks up a fresh row while enrol is still sending its welcome.
- `MAX_ROWS_PER_RUN` (50) bounds a run. If more rows are due, the rest wait a day.
