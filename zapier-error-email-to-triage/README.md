# zapier-error-email-to-triage

Turns Zapier's failure alert emails for work.flowers Code Zaps into tickets in the **Zapier Error Triage** Notion database (`db78a092-515d-40e6-9416-aab114460f86`).

It replaces the `errorsDelta` sync in the notion-workers `zapier-durables-docs` worker, which walked every durable's run history hourly to find failures. That walk existed because durables used to send no failure notification. Zapier now emails the Zap owner on every failed run, about three minutes after it happens, so the walk was paying Notion credits for something an email already tells us.

## Trigger

Gmail **New Email Matching Search** on dennis@work.flowers:

```
from:notifications@mail.zapier.com subject:("had an error" OR "couldn't run" OR "Needs review" OR "Needs your attention" OR "Fix ready for review") -subject:"zapier-error-email-to-triage"
```

**This Zap never processes its own alerts.** On 2026-10-26 Zapier's platform-wide daily compute-spend limit (`compute_spend_global_exceeded`) stopped runs from starting. Each unstarted run sent a `couldn't run` email, and each email triggered another unstarted run, about 16 runs a minute until the Zap was disabled. An unstarted run never reaches the code, so the exclusion has to be in the Gmail query. `extractAlert()` also skips an alert naming this Zap or its workflow id (`skipped: self-alert`), which covers a run that starts and fails the same way every time. Zapier's email to the owner remains the alert for this Zap's own failures.

Zapier sends three alert subjects for Code Zaps, and all are ticketed:

| Subject | Meaning |
|---|---|
| `Your Zap "<name>" had an error` | the run failed in our code |
| `Your Zap "<name>" couldn't run` | a Zapier-side failure (the 2026-09-15 outage, `upstream_rejected`) |
| `Needs review: <name>` | Zapier's automatic diagnosis looked at a failed run and wants a fix approved in the editor (the 2026-11 name) |
| `Fix ready for review: <name>` | the same email, renamed by 2026-12-08 (`agma_approval_request`) |
| `Needs your attention: <name>[ · <deployment>]` | Zapier's diagnosis could not fix the run (`agma_escalation`), renamed by 2026-12-08. Can be the only alert a failure gets |

`Fix applied: <name>` (`agma_fix_applied`) is not ticketed: it reports a fix Zapier published itself, for a run that already had its own alert. Such a fix changes the live Zap outside this repo, so it is worth reading when it arrives.

The search only narrows what Gmail polls. `extractAlert()` re-checks the exact sender and subject shape.

### `Needs review` alerts (since 2026-11-19)

Everything here applies to all three diagnosis subjects. **`Needs your attention` was missed until 2026-12-09:** it was the only alert for that morning's zapier-partner-lead-status-to-notion failure, and the Gmail search didn't match it, so no ticket was made. A multi-deployment Zap's subject ends in ` · <deployment>` (`· daily sweep`), which is dropped from the Zap name.

**This email can replace the `had an error` one.** On 2026-11-19 a drive-invoice-to-xero run failed (`StepExhaustedError`, Xero `Email address must be valid`). Its only alert was `Needs review: drive-invoice-to-xero`, three minutes later, so no ticket was made until the subject was added here.

The email names no error. It has no `Workflow:` line and no `Error` block, only a "Review workflow" link, `zapier.com/workflow/<id>/v/<version>?…&source=agma_approval_request`. So:

- The workflow id comes from that link, and the Zap name from the subject.
- The template check is the link's `source` marker: `agma_approval_request` when a fix awaits approval, or `agma_escalation` when Zapier could not fix the run itself (first seen 2026-11-20 on supercut-to-youtube; shipped by a direct publish that day and committed here on 2026-11-27). Without either the email throws, like any other alert that no longer parses.
- The error comes from the run lookup, as for the other alerts. A found run gives the same signature a `had an error` email would, so both kinds land on one ticket.
- When the run can't be found, the message is a fixed `Zapier diagnosed a failed run and wants a fix approved in the editor`, with Error Type `Needs review`. Every such alert for a Zap then shares one ticket.

**One run, two alerts, one count.** If Zapier sends both emails for a run, the second finds a ticket whose `Last Seen` is in the same minute as the run's start and changes nothing (`action: duplicate-alert`). That check is by minute because Notion stores `Last Seen` to the minute. It applies only when the run was found, since otherwise `Last Seen` is the email's time and says nothing about which run. Two different runs of one fault starting in the same minute therefore also count once.

The diagnosis itself, and approving a fix, stay in Zapier. The ticket doesn't link to the conversation.

## Flow

```mermaid
flowchart TD
  A[Gmail: Zapier alert email] --> B{Empty payload?}
  B -- yes --> Z1[skip: empty-payload]
  B -- no --> C{Sender + subject<br/>match an alert?}
  C -- no --> Z2[skip: not-an-alert]
  C -- yes --> SA{About this Zap<br/>itself?}
  SA -- yes --> Z4[skip: self-alert]
  SA -- no --> D{Body parses?<br/>workflow id + message}
  D -- no --> X[throw: template changed]
  D -- yes --> E{check-account:<br/>getWorkflow}
  E -- not found --> Z3[skip: not a work.flowers Zap<br/>e.g. Knoxx account]
  E -- found --> R[find-run:<br/>failed run closest to the email]
  R -- found --> J[run-journal:<br/>getDurableRun → failing step]
  R -- not found --> S[signature from the email]
  J --> S2[signature from the run<br/>= the worker's format]
  S --> L[find-zap-row:<br/>index Table, else Zaps DB]
  S2 --> L
  L --> I{find-ticket-index:<br/>signature in the Table?}
  I -- no --> H[create-ticket:<br/>Untriaged, Occurrences 1<br/>+ write-ticket-index]
  I -- yes --> F[find-ticket:<br/>Triage by Signature]
  F -- gone --> H
  F -- exists, same run<br/>already counted --> Z5[duplicate-alert:<br/>no change]
  F -- exists --> G[update-ticket:<br/>Occurrences +1, Last Seen,<br/>reopen if Resolved, link Zap]
```

## How the email becomes a ticket

The email carries only the Zap name, the workflow id (from the "Open in workflow manager" link) and Zapier's readable error message. Everything else comes from Zapier itself, through the durable's own ambient SDK credentials (`@zapier/zapier-sdk/experimental`, no connection needed, verified 2026-10-03):

1. **Account check, `getWorkflow`.** Knoxx-account Zaps alert the same inbox (`batch-so-creation-cron` did on 2026-09-15). Their ids answer `Workflow not found` and are skipped. Any other error throws and retries, so a transient failure never skips a real Zap. This asks Zapier rather than the daily-synced Zaps table, so a brand-new Zap counts from its first failure.
2. **The failed run, from run history.** The runs API is paged newest-first, and the durable picks the `failed`, non-draft run whose `updated_at` is closest to the email, within 30 minutes before and 2 minutes after. Observed: the email lands ~2 s after the run finishes. It goes through the raw API client, not `listWorkflowRuns`, because the SDK's strict schema rejects a whole page containing an editor draft run (the worker hit the same thing).
3. **The failing step, from the run's journal (`getDurableRun`).** It takes the last operation that didn't complete, same as the worker's `failureDetail`. That operation's own error is the real cause, e.g. *"Provided ID … is a database, not a page"* behind a run error that only says *Step "check-page-access" exhausted all retry attempts*. It is logged to the run's history but **not** written to the ticket, because the body and the `Root Cause` select belong to whoever triages. The journal also carries a stack trace, which the worker's notes said Zapier never exposes. That is no longer true.

Steps 2 and 3 are enrichment. If either fails or finds nothing, the ticket is still made, from the email alone.

## What a ticket is

One ticket per **signature**: `<workflow id> · <error type> · <normalised message>`. The normalisation is ported from the worker's `normaliseMessage` and strips ids, timestamps, semver and appended JSON dumps, so a recurring fault lands on one ticket.

**A step's cause is part of the message (since 2026-12-09).** A `StepExhaustedError` only says `Step "x" exhausted all retry attempts.`, so every cause on one step used to share a ticket. On 2026-12-09 a Zapier-side `action_not_found` on xero-invoice-alerts' `fetch-invoices` became the 9th occurrence of an old ticket marked `Won't fix`, where nobody would see it. The run row carries the step's last error under `error.details.cause`, so its code (the API's `errors[0].code`, else `code`, else `name`) and message are appended: the message becomes `Step "fetch-invoices" exhausted all retry attempts. Cause: action_not_found: The action you are trying to use cannot be found.` and the signature ends `… ← action_not_found: …`. The cause has its own 120-character budget. A new cause now opens a new ticket, and `Won't fix` keeps covering only the cause it was decided for. **One-off cost:** the first recurrence of each existing step-exhaustion fault after this change opens a new ticket rather than counting on the old one, which carries the email-era signature.

- **When the run is found** (the normal case), the error type is the run's `details.name` or `code` (`StepExhaustedError`, `execution_failed`, `upstream_rejected`). The signature and title are **byte-identical to the worker's**, so a fault the worker ticketed before 2026-10-03 recurs onto its existing ticket. Covered by tests against ZAP-54 and ZAP-57.
- **When it isn't**, the error type is `Zap error` or `Couldn't run` (from the subject) and the message is the email's wording.

Writes:

- **New signature:** a ticket is created with `Status = Untriaged`, `Occurrences = 1`, `First Seen`/`Last Seen` (the run's start, else the email's time), `Error Type`, `Error Message`, and `Failing Step` when the journal named one. `Zap` is linked when its row exists. The ticket is then recorded in the index Table.
- **Repeat:** `Occurrences` goes up by one and `Last Seen` moves. A `Resolved` ticket goes back to `Untriaged`. `Won't fix` is a deliberate verdict and stays closed. `Zap` is filled in if it was missing.
- **Hands off:** the page body, `Priority`, `Assignee`, `Root Cause`, `Resolution Notes`, `Resolved on`, `Due`, `GitHub Pull Requests`, and `Zap Runs`.

**`Zap Runs` is no longer written (since 2026-12-10).** The Runs rows come from the worker's daily `runsDelta`, and the failed run is minutes old when its alert arrives, so the lookup always missed: none of the 36 tickets this Zap created from 2026-10-04 to 2026-12-10 had a run linked, and each alert paid a Notion query for it. Older tickets keep the runs the worker linked. The signature carries the workflow id and `First Seen`/`Last Seen` carry the run's start, which is enough to find the run in Zapier.

**A brand-new Zap's first ticket has no `Zap` link**, because its Zaps row comes from the worker's daily `zapsSync`. It is filled in when the same signature recurs.

## The index Table (since 2026-12-10)

Every Notion call goes through `sdk.fetch` and costs a Zapier task, while Zapier Table reads and writes are free. So the two lookups that used to be Notion queries on every alert go to the **Zapier Error Triage index** Table (`01M9FP810XKYVW4V3AXZ932T2C`) first:

| Key | Page ID | Signature | Written | A miss means |
|---|---|---|---|---|
| `zap:<workflow id>` | the Zap's row in Zapier Zaps | empty | on the first Notion hit | ask Notion (1 task), and cache a hit |
| `ticket:<hash>` | the ticket | the full signature | when a ticket is created | **a new signature**: create the ticket without asking Notion |

- The ticket key is a 53-bit hash of the signature (`hash53`), because a signature runs to ~300 characters and a Table text field holds 255. The full signature is stored beside it and compared on read, so a hash collision can't put an alert on another fault's ticket.
- **A Table hit still reads the ticket from Notion** (`find-ticket`, by Signature, 1 task), because `Status` and `Occurrences` are edited there by hand. If the ticket is gone (trashed, or its Signature edited), a new one is created and the row repointed.
- **The Table is authoritative for "no ticket yet".** The 82 distinct signatures in the triage DB were backfilled on 2026-12-10 (the 9 identical `compute_spend_global_exceeded` tickets from 2026-10-26 share one row). A ticket created by hand, or by a run between that backfill and this version's publish, isn't in the Table, so its next alert opens a second ticket, which then becomes the indexed one. Merge the two by hand. To re-run the backfill, list `Signature` and page id for every ticket and write one row each with `create_records`, keyed by `hash53` from `workflow.ts`.
- Deleting a row is safe: a `zap:` row is re-cached on the next alert, and a missing `ticket:` row gives a duplicate ticket as above.

## Cost

About 30 to 40 ticketed alerts a month (23 new tickets and 26 occurrences first seen in the 30 days to 2026-12-10, plus repeats on older tickets). Only Notion calls cost tasks: `getWorkflow`, the runs API and `getDurableRun` are Zapier's own API on the ambient credentials, and the index Table is free.

| Path | Before 2026-12-10 | Now |
|---|---|---|
| New signature | 4 (Zaps row, Runs row, ticket query, create) | 1 (create), +1 the first time a Zap alerts |
| Repeat | 4 (Zaps row, Runs row, ticket query, update) | 2 (ticket query, update) |
| Second alert for one run (`duplicate-alert`) | 3 | 1 |
| Skips (empty ping, not an alert, self-alert, Knoxx Zap) | 0 | 0 |

That is roughly 140 tasks a month down to about 50. A failed Notion call costs nothing, so the template retry in `createPageWithTemplate` adds no task.

## Unrecognised payloads

This repo throws on unrecognised payloads (see `CLAUDE.md`):

- **An empty ping skips.**
- **An alert about this Zap itself skips** (`self-alert`), to prevent a self-trigger loop. See "Trigger".
- **A non-alert email skips.** The Gmail search is fuzzy, so a non-alert match is expected noise, not a schema change.
- **An email from Zapier's alert sender with an alert subject whose body no longer parses THROWS.** That means Zapier changed the template, and skipping it would silently stop all ticketing.

## Concurrency

Two alerts for the same new signature arriving within seconds of each other can both find no ticket and both create one. The 2026-09-15 outage produced 14 failures of one Zap in 50 minutes, so this is possible, but each is a separate Gmail poll and they are spread out in practice. Duplicates are harmless and can be merged by hand. Repo posture: accept rare duplicates rather than build a lock (see "Concurrency" in the shared rules).

## Prerequisites

- The triage and Zaps data sources must be shared with the **Zapier** integration that backs `notion_wf` (`02b73654-…`). They were created by the worker, so they weren't shared by default; sharing the parent page *Next-Gen Zaps DB* covers both. Unshared, the API answers `404 object_not_found`.
- The triage database must stay **detached** from the worker (`ntn workers databases detach errors`, done 2026-10-03). While it was worker-managed, its columns were read-only to everything but the worker's sync.

## Testing

```shell
npm test        # offline, 25 checks: the three real alert emails in fixtures/, the self-alert skip, run matching,
                # journal parsing, the one-run-two-alerts guard, and signature/title parity with worker
                # tickets ZAP-54 and ZAP-57
```

Verified live with `run-durable` on 2026-10-03, against the production Notion databases:

| Case | Result |
|---|---|
| Email-only, new signature | `created`: ZAP-58, `Untriaged`, `Occurrences 1`, `Zap` linked |
| Email-only, same email again | `updated`, `Occurrences 2` |
| Email-only, ticket set to `Resolved` | `updated`, `reopened: true`, back to `Untriaged` |
| Workflow id not in the account | `skipped: not-a-work.flowers-zap` (the first build checked the Zaps table; now `getWorkflow`, which answers `Workflow not found` for a foreign id) |
| With run lookup: the 2026-09-30 `had an error` email | `runFound: true`, matched run `01a0f097…` (finished 04:34:52, email 04:34:54), signature identical to the worker's **ZAP-57**, which was updated and reopened |
| `getDurableRun` on the 2026-09-28 `check-page-access` failure | failing step `check-page-access`, cause and stack trace present |

ZAP-58 was a test ticket and was moved to the Notion trash. ZAP-57 was restored by hand afterwards (`Occurrences 1`, `Resolved`, and its original `Resolved on`, which the status automation re-stamps when `Status` moves back to `Resolved`).

`fixtures/` holds the real `had an error` (2026-09-30, `slack-thread-to-notion-discussion`), `couldn't run` (2026-09-30, `gcal-event-updated-to-meeting-note`), `Needs review` (2026-11-19, `drive-invoice-to-xero`, invisible filler lines dropped) and `Needs your attention` (2026-12-09, `zapier-partner-lead-status-to-notion · daily sweep`, trimmed) emails, reshaped to the Gmail trigger's field names.

The `Needs review` path has been tested offline only, not with `run-durable`. A live run would write to the production triage database.
