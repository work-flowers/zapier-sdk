# Xero Invoice Alerts

Durable workflow, **five deployments of one source**, that sends the three Xero alerts that used to be three
separate Zaps, deduped through its own state Table, and marks paid expense claims.

> ### ⚡ Since 2026-11: four 15-minute Xero pollers, with the schedule as backstop
>
> | Deployment | Trigger | Does |
> | --- | --- | --- |
> | `poll-bill-draft` | Xero `bill`, status=draft, every 15 min | #finance Slack alert |
> | `poll-bill-authorised` | Xero `bill`, status=authorised, every 15 min | subcontractor approval email as a Gmail **draft** (account 490 only, not `SS-` setup-session bills) |
> | `poll-sales-invoice-draft` | Xero `sales_invoice_v2`, status=draft, every 15 min | #finance Slack alert |
> | `poll-bill-paid` | Xero `bill`, status=paid, every 15 min | sets a pending [expense claim](#expense-claims-marking-paid) to Paid (added 2026-11-11); no alert |
> | `daily-sweep` | Schedule, weekdays 9:00 AM | backstop for all four |
>
> The interval comes from the undocumented trigger param `_zap_polling_interval_minutes: 15` (Zapier support's
> "temporary workaround", verified 2026-11-04); without it a durable poller runs ~1/min. ~96 Xero calls a day
> per poller, ~384 in all, against the tenant's 5,000. A poll run carries one invoice through the **same**
> per-invoice loop and alert-state Table as the sweep, so whichever path sees an invoice first alerts and
> the other finds it already alerted. Alerts now land within ~15 minutes instead of up to a working day.
>
> **First-poll guard:** a polled invoice last updated before the sweep's 7-day window is skipped as stale,
> so (re-)enabling a poller can't flood #finance or email subcontractors about old bills.
>
> If Zapier withdraws the param, delete the four poller deployments; the sweep alone is the pre-2026-11
> behaviour. The sections below describe the sweep, which is unchanged.

> ### 🔁 One schedule replaced three Xero pollers
>
> | Retired Zap | Old trigger | Now |
> | --- | --- | --- |
> | [`xero-draft-bill-to-slack-alert`](../xero-draft-bill-to-slack-alert/) | `bill`, `status=draft` | the `slack-bill-draft` channel here |
> | [`xero-bill-approved-to-subcontractor-email`](../xero-bill-approved-to-subcontractor-email/) | `bill`, `status=authorised` | the `email-subcontractor` channel here |
> | [`xero-draft-sales-invoice-to-slack-alert`](../xero-draft-sales-invoice-to-slack-alert/) | `sales_invoice_v2`, `status=draft` | the `slack-sales-draft` channel here |
>
> **~4,320 Xero API calls/day → ~24.** All three are disabled, not deleted. See
> [Why a schedule](#why-a-schedule).

## What it does

1. **Trigger** — *Every Day* at 9:00 AM (account time, Asia/Singapore), **weekdays only**. Costs Xero
   nothing. It was hourly until 2026-10-31; see [Cadence and cost](#cadence-and-cost).
2. **Read Xero once** — `GET /Invoices?where=UpdatedDateUTC>=<today−7d>`, bounded to 3 pages.
3. **Classify** each invoice. Anything that isn't one of the three cases below is ignored, which is
   the large majority: `PAID`, `VOIDED`, `DELETED`, `SUBMITTED`, and authorised *sales* invoices.
4. **Dedupe** against the [state Table](#dedupe-the-part-that-replaced-zapiers-polling-dedupe): an
   alert fires only if the invoice's current qualifying status differs from the one we last alerted on.
5. **Re-read the invoice in full** before alerting, but only when it is needed: always on the sweep, and on
   a poll run only if the payload lacks something that alert uses. Then send it and record the new state.
   See [When an invoice is re-read](#when-an-invoice-is-re-read).
6. **Mark paid expense claims.** Read the `pending` rows of the **Expense Claim Bills** Table (free). Any of their bills that this pass read as `ACCPAY` + `PAID` moves its Notion expense claim to **Paid**, and its row to `paid`. This reuses the invoices already fetched, so it costs **no extra Xero calls**. See [Expense claims](#expense-claims-marking-paid).

| Type + status | Channel | Destination |
| --- | --- | --- |
| `ACCPAY` + `DRAFT` | `slack-bill-draft` | Slack **#finance** |
| `ACCPAY` + `AUTHORISED` | `email-subcontractor` | approval email to the vendor, **created as a Gmail draft** for Dennis to send — **only** with a Subcontractor Fees (`490`) line item and a valid email, and never for a setup-session bill (`SS-YYYY-MM-NAME`) |
| `ACCREC` + `DRAFT` | `slack-sales-draft` | Slack **#finance**, with per-item line items |

```mermaid
flowchart TD
    PL["⚡ 4 Xero pollers · every 15 min<br/>bill draft · bill authorised · sales invoice draft · bill paid<br/><i>one invoice per run · a paid bill goes on to the expense-claim check</i>"] --> AGE{"updated within<br/>7 days?"}
    AGE -- no --> STALE["⏹ stale — skip<br/><i>first-poll guard</i>"]
    AGE -- yes --> C
    T["⏰ Schedule: weekdays 9:00 AM<br/><i>backstop · 0 Xero calls to fire</i>"] --> P["🔎 probe alert-state table<br/><i>free</i>"]
    P --> PR{"table empty?"}
    PR -- "yes" --> PRIME["🌱 PRIMING RUN<br/>record state · send NOTHING<br/><i>mirrors a poller's first poll</i>"]
    PR -- "no" --> Q
    PRIME --> Q
    Q["🏦 Xero · GET /Invoices<br/><b>where UpdatedDateUTC >= today−7d</b><br/><i>1 call · max 3 pages</i>"]
    Q --> C{"classify<br/>type + status"}
    C -- "none of the three" --> IG["⏹ ignored<br/><i>PAID · VOIDED · SUBMITTED · …</i>"]
    C -- "qualifies" --> S["🔎 state row by invoice id<br/><i>free</i>"]
    S --> D{"status ≠<br/>last_alerted_status?"}
    D -- no --> TOUCH["✅ refresh last_seen only<br/><i>no alert</i>"]
    D -- yes --> CAP{"alert cap<br/>reached?"}
    CAP -- yes --> HOLD["⏸ leave state UNRECORDED<br/><i>next fire retries · drains gradually</i>"]
    CAP -- no --> SSQ{"authorised bill<br/>numbered SS-YYYY-MM-…?"}
    SSQ -- yes --> SK0["⏹ skip — setup-session bill<br/><i>its consultant already gets<br/>a payout email · no Xero read</i>"]
    SSQ -- no --> HAVE{"poller payload with<br/>everything this alert uses?"}
    HAVE -- "yes · 0 tasks" --> R{"which channel?"}
    HAVE -- "no, or the sweep" --> F["🏦 Xero · GET /Invoices/{id}<br/><i>full read · 1 task</i>"]
    F --> R

    R -- "ACCPAY DRAFT" --> SB["💬 Slack #finance<br/>New Bill Alert"]
    R -- "ACCREC DRAFT" --> SS["💬 Slack #finance<br/>Invoice Details + line items"]
    R -- "ACCPAY AUTHORISED" --> G1{"a line item coded<br/>to account 490?"}
    G1 -- no --> SK1["⏹ skip — not subcontractor work<br/><i>state still recorded</i>"]
    G1 -- yes --> G2{"vendor has a<br/>valid email?"}
    G2 -- no --> SK2["⏹ skip — no email in Xero<br/><i>state still recorded</i>"]
    G2 -- yes --> EM["📝 Gmail draft → vendor<br/>Invoice … Approved<br/><i>Dennis sends it</i>"]

    SB --> W["💾 record state<br/>last_alerted_status = current"]
    SS --> W
    EM --> W
    SK0 --> W
    SK1 --> W
    SK2 --> W
```

## Why a schedule

Xero rate-limits **per tenant**: 60 calls/minute and **5,000 calls/day**. On 2026-08-06 five Xero
*polling* triggers on tenant `62699a8c` exhausted the daily limit, taking every Xero Zap in the
workspace down for ~10 hours and dropping two invoices in
[`drive-invoice-to-xero`](../drive-invoice-to-xero/). Read off Xero's own headers, not inferred:

```
x-rate-limit-problem: day
x-daylimit-remaining: 0        ← daily quota gone
x-minlimit-remaining: 60       ← per-minute budget untouched, so NOT a burst
```

**A durable polling trigger cannot be throttled.** The `--trigger` payload accepts only
`selected_api` / `action` / `authentication_id` / `params` — verified across all 43 live triggers in
the account — so there is no interval to turn down. A schedule trigger is the knob that doesn't
otherwise exist: it costs Xero nothing, and moving the read into the workflow body changes the cost
basis from *polls per day* to *fires per day*.

| | Xero calls/day |
| --- | --- |
| Three polling triggers | ~4,320 |
| One hourly schedule + one windowed read (until 2026-10-31) | ~24 (+1 per alert actually sent) |
| One weekday schedule + one windowed read | **~1** (+1 per alert actually sent) |

Of Xero's 47 triggers, only `updated_invoice_v2` supports push delivery (it's the one with a
`trigger_preference` field), and it was already in use by
[`xero-invoice-paid-to-gmail-confirmation`](../xero-invoice-paid-to-gmail-confirmation/). Webhooks
were not an option for any of these three.

### When an invoice is re-read

A detail read (`GET /Invoices/{id}`) costs 1 task. Until 2026-12-23 every alert paid for one. The pollers
already deliver the full invoice, so a poll run now builds the alert from its payload, and
`missingForAlert` decides per alert whether anything is missing:

| Alert | Re-read when any of these is missing |
| --- | --- |
| New Bill Alert | vendor, total, currency, due date, invoice number |
| Sales invoice details | customer, date, due date, currency, amount due, total tax, invoice number, line items, or a line's description, quantity or amount |
| Subcontractor email | line items, or a line's account code when no line is on `490`; then email, name, total, currency, due date, invoice number |

A field that is genuinely blank in Xero also causes the read, which costs a task and changes nothing.
**The sweep always re-reads**, because Xero's list response is not guaranteed to carry line items or
the contact's email.

Checked by replaying all 38 poller runs from 2026-11-04 to 2026-12-18: none would have needed the
re-read, and all 29 Slack alerts came out identical to the ones posted. **The trade:** the alert shows
the invoice as the poller saw it, not as it was a few seconds later.

`npm test` covers the decision offline.

### Cadence and cost

**Tasks per run** (Tables, triggers and skips are free):

| Run | Tasks |
| --- | --- |
| Poll run that alerts | **1** (the Slack post or Gmail draft); 2 if the payload was incomplete |
| Poll run that skips (already alerted, stale, no `490` line, setup-session bill) | **0** |
| Poll run on a paid bill | 0, or 1 when it marks an expense claim Paid |
| Sweep | 1 per page read, normally 1, plus 2 for any alert the pollers missed |

Dropping the re-read saves about 27 tasks a month (27 detail reads from 2026-11-23 to 2026-12-22).

Each sweep fire makes at least one Xero read (`runAction`, 1 task per page), plus one detail read and
one send per alert. The read is an app action, so every fire costs at least 1 task from 2026-12-01,
even though Zapier dropped its planned 1-task floor for runs with no app action on 2026-11-12.
Hourly was ~720+ tasks a month, almost all of it fires that found nothing to alert on. Since
2026-10-31 it fires **once each weekday at 9:00 AM**, ~22 fires a month.

**The trade:** a draft bill, a draft sales invoice or a bill approval now waits up to a working day
for its alert, and a Friday change waits until Monday. A paid expense claim also moves to **Paid**
the next weekday morning. The 7-day window comfortably covers the weekend, and `MAX_ALERTS_PER_RUN`
(25) still drains any larger backlog across later fires.

**Wanted next:** fires at 9 AM, 1 PM and 5 PM each weekday (~65 a month), deployed as two extra
deployments of this same source. That waits on `scripts/publish-changed-zaps.mjs` learning to create
a pending deployment inside `deployments[]`, which it can't do today.

A polling trigger is still ruled out (rechecked against SDK 0.119.0 on 2026-10-31): a durable
trigger has no interval field, so the three pollers this replaced would be back to ~4,320 Xero calls
a day. `updated_invoice_v2` is push, but it delivers sales invoices only, so it can't carry the two
bill channels.

### The window is on `UpdatedDateUTC`, not `Date`

This is the load-bearing detail. A bill issued three weeks ago and **approved today** still carries
its original `Date`, so a window on `Date` would never see the approval — the single most important
event this Zap detects. `UpdatedDateUTC` bumps on both creation and status change, which is exactly
the event set required.

The 7-day overlap also makes the sync **self-healing**: a failed run, or a day the Zap spent
disabled, is simply re-read on the next fire. A polling trigger could never do that — it primed its
dedupe on first poll, so a gap was permanent.

## ⚠️ Why the two bill pollers couldn't just be merged

They *look* redundant — identical `selected_api`, action, credential and organization, differing
only in `status`. They are not. **Each polling subscription keeps its own dedupe store**, so with
`status: authorised` a bill enters that store only when it *becomes* authorised. That is what made
approval detectable at all.

One unfiltered poller would have seen the bill as draft, fired, and then deduped that `InvoiceID`
forever — **silently losing every draft → authorised transition** and killing subcontractor emails
with no error anywhere. Moving to a schedule with our own state makes transition detection
deliberate rather than an artifact of Zapier's plumbing.

## Dedupe: the part that replaced Zapier's polling dedupe

Zapier Table **`01KZACA2ZA3XJWWGSMNEC381ZE`** ("Xero Invoice Alert State"), one row per invoice,
keyed on `xero_invoice_id`, 14 fields. Created via the **SDK** (`create-table` +
`create-table-fields`) rather than the Tables *actions*, because the actions silently drop bad values
and cap at 8 field types while the SDK validates. Reads and writes cost no tasks.

**The rule:** `last_alerted_status` is the dedupe key. An alert fires only when an invoice's current
qualifying status differs from the status we last alerted on. So a bill alerts once as `DRAFT` and
again when it becomes `AUTHORISED`, but never twice for the same status however many times the 7-day
window re-reads it.

### Three safeguards worth knowing

- **Priming.** If the state-table read *succeeds* and returns zero rows, the run records state for
  every qualifying invoice and sends **nothing** — mirroring how a polling trigger primes its dedupe
  on first poll. Without it, the first fire would alert on every qualifying invoice at once.
  A **failed** read is deliberately *not* treated as empty: it throws and the step retries, because
  mistaking a failure for an empty table would silently suppress every alert.
- **Blast radius.** `MAX_ALERTS_PER_RUN` (25) is a safety valve, not an optimisation. If the table
  were ever emptied, one fire could otherwise post hundreds of messages. Anything over the cap keeps
  its state **unrecorded**, so the next fire picks it up and the backlog drains gradually.
- **A skipped invoice still records state.** A bill failing the `490` filter, or a vendor with no
  email, records its alerted status anyway — otherwise the filter would be re-evaluated and re-logged
  on every fire forever. `last_skip_reason` keeps the reason visible and `alert_count` is not bumped.

## Behaviour ported from the retired Zaps

Message text, emoji, the `go.xero.com` deep link, the Subcontractor Fees (`490`) filter, the
no-email skip, and the per-item line-item rendering that fixed the classic Zap's flattened-array
jumble are all carried over verbatim. One deliberate change:

> ### ⚠️ The subcontractor email no longer carries an attachment
>
> The retired Zap attached the vendor's **own uploaded invoice**, read from the `bill` trigger
> payload's `attachments[].file` Zapier hydrate references. A raw Xero API read cannot produce
> those — Xero exposes only `upload_attachment` (**write**), with no read counterpart, and hydrate
> refs exist only inside a trigger payload.
>
> Agreed 2026-08-06 on two grounds: the attachment was the vendor's own document, which they already
> have; and the retired Zap had **never actually sent** — its classic predecessor's step was
> published `paused: true` and the durable itself had **0 runs** — so no recipient experience
> regressed.

## Expense claims: marking Paid

[`expense-claim-to-xero-bill`](../expense-claim-to-xero-bill/) raises a bill for each approved Notion expense claim. It also writes a `pending` row (`xero_invoice_id`, `notion_page_id`, `bill_number`) to the Zapier Table **Expense Claim Bills**, `01M4BBZ4ET36BQ29EAXJ5833JZ`. After the alerts, this Zap:

1. lists the `pending` rows (free; no task, no Xero call);
2. matches them against the invoices it has just read. A bill that is `ACCPAY` + `PAID` sets the claim's Notion **Status** to **Paid**, and the row to `paid`, with `paid_at` set to Xero's `FullyPaidOnDate`;
3. when Notion refuses (claim deleted, Status renamed, or the integration not allowed to edit Status), closes the row as `error` and **fails the run once** at the end, after every alert has gone out. It doesn't stay `pending` and turn every hour red.

Two paths run these steps:

- **`poll-bill-paid`** (since 2026-11-11) hands over one newly paid bill every time Xero reports one, within ~15 minutes. The run skips the alert loop (a paid bill has no alert) and checks just that bill against the `pending` rows. Most paid bills belong to no claim, so most of these runs match nothing and write nothing. The draft and authorised pollers never carry a paid bill, so they skip the Table read.
- **`daily-sweep`** checks every bill in its 7-day window, so it catches a paid bill the poller missed: one paid before the poller was enabled (a new durable poller primes its dedupe and never delivers what already existed), or during an outage.

It lives here, and not in a Zap of its own, because Xero has no push trigger for a paid bill. `updated_invoice_v2` delivers sales invoices only (verified 2026-10-07). Until 2026-11 a polling "New Bill / paid" trigger was ruled out at ~1,440 Xero calls a day; at the 15-minute interval it is ~96. A poller payload sends `FullyPaidOnDate` as an ISO string and the sweep's `GET /Invoices` as `/Date(ms)/`; `toIsoDate` reads both. **Limit:** a bill paid while both paths are down for more than the 7-day window is never seen.

## Testing without sending

```bash
zapier-sdk --experimental trigger-workflow 019fd4cc-6d23-7aa4-964a-ddc6cf489a1b --input '{"dryRun":true}'
```

A dry run computes the whole pass against live Xero data, reports what it *would* send, and writes
no state. It is the safe way to inspect this Zap.

## Maintainer notes

- **Per-invoice steps go through `indexedStep(ctx, id, run)`.** Zapier's publish-time analyzer began refusing template-literal step IDs in a workflow body on 2026-09-03, after this Zap's last publish, and it doesn't follow `ctx` into a helper. The IDs (`find-state-003`, …) are unchanged, so runs already in progress replay against the same journal.

- **`everyDay` takes `hod` (e.g. `"9:00 AM"`) and `weekends`, not `moh`.** `moh` is `everyHour`'s, and
  there it must be the string `"00"`, not the integer `0` — publishing the integer is rejected with
  `ZAPIER_VALIDATION_ERROR: '0' is not an allowed value for 'moh'`, loudly, unlike the *silent*
  trigger-claim failures documented elsewhere in this repo. Rely on neither: verify
  `triggers[0].status == "active"` after every publish.
- **`details.webhook_url` on this trigger is Zapier's own plumbing** for the schedule subscription,
  not a catch URL. Nothing external should ever POST to it.
- **A new field in an alert must also go into `missingForAlert`**, or a poller payload without it would
  alert as "(unknown)" instead of falling back to the
  [detail read](#when-an-invoice-is-re-read).
- **Never write `new Date` (or `Date.now()`) in the workflow body outside a `ctx.step`.** The durable
  runtime's `Date` Proxy throws `DeterminismViolation` before inspecting its arguments, so a
  deterministic `new Date(Date.UTC(...))` fails as hard as a clock read. The only clock read here is
  inside `ctx.step("now")`; all date maths is integer arithmetic.
- **Table datetimes are written with an explicit `Z`.** A bare `YYYY-MM-DD` is read in the account's
  timezone (Asia/Singapore) and lands 8 hours off.
- **Per-item step names are index-based off a batch sorted by invoice id**, and the batch is memoized
  by the `fetch-invoices` step — so a retry can never re-map an index onto a different invoice. The
  two `create-state-<tag>` call sites sit on mutually exclusive branches.
- **`from` is deliberately unset on the Gmail action.** The connection already sends as
  `dennis@work.flowers`, and the field is a dynamic enum that rejects an unvalidated literal.
- **The subcontractor email is a Gmail draft, never a send** (since 2026-12-11, Dennis's call).
  `draft_v2` gets the same recipient, subject and body the `message` send had; the email reaches the
  vendor only when Dennis presses Send. A drafted email counts as alerted, so the state Table is
  unchanged and the draft is not re-created on the next pass.
- **Setup-session bills get no approval email** (since 2026-12-11). Bills numbered
  `SS-YYYY-MM-NAME` are the consultant payout bills raised by
  [`drive-screenshot-to-xero-sales-invoice`](../drive-screenshot-to-xero-sales-invoice/), which already
  drafts a payout-breakdown email to the consultant. `isSetupSessionBill` matches the number
  (case-insensitive) on the poller payload or list response, before any detail read, so the skip costs no Xero call or
  task; it is checked again on the full read in case the list left the number out. The skip records
  state with `last_skip_reason`, like the other filters.
- **Reviving any of the three retired Zaps would double-alert** *and* put ~1,440 Xero calls/day back
  on the tenant. Don't re-enable them; change this Zap instead.
