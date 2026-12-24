# Xero Invoice Paid → Gmail Payment Confirmation

Durable workflow (trigger **`read`** — "Updated Sales Invoice" — `XeroCLIAPI@2.23.1`, filtered to
`change: paid`) that drafts a payment confirmation to the customer in Gmail when one of our sales
invoices is settled. Migrated from the classic Zap *"Send Gmail payment confirmation when invoice paid in
Xero"*.

> **Since 2026-12-11 this workflow creates a Gmail DRAFT and never sends** (Dennis's call). The
> confirmation lands in Drafts in `dennis@work.flowers` with the same recipients, bcc, subject and
> body the send used to have, and goes to the customer only when Dennis presses Send. Until then it
> was the only Zap here that mailed someone outside work.flowers with no human in the loop. The bcc
> to `dennis@work.flowers` is kept, so a sent confirmation still lands in that inbox.

## What it does

1. **Trigger** — Xero *Updated Sales Invoice*, `change: paid`, one run per update.
2. **Excluded contacts** skip here, before any paid call: Notion Labs, Inc. (since 2026-12-18, at
   Dennis's request). Notion's setup-session invoices are settled through Lumanu/PartnerStack, so a
   confirmation to Notion's own contact is noise. Matched on Xero `ContactID` (`EXCLUDED_CONTACTS` in
   `workflow.ts`), read from the trigger item's `invoice.Contact.ContactID`. If a payload lacks it,
   the same check runs again after the re-read, so the contact is still never mailed.
3. **Re-read the invoice** from Xero by id. The trigger says *something changed*; the email asserts
   *we received your payment*. Only Xero can confirm that, so it is asked.
4. **Guard — settled in full?** `Status == PAID` **and** `AmountDue == 0`. Anything else stops here.
5. **Build the recipient list** from the contact and its contact persons.
6. **Draft** the confirmation in Gmail (bcc `dennis@work.flowers`). Nothing is sent.

```mermaid
flowchart TD
    T["💸 Xero: Updated Sales Invoice<br/><i>change: paid · one run per update</i>"] --> E{"invoice id or<br/>number in payload?"}
    E -- no --> X0["⏹ skip"]
    E -- yes --> XC{"excluded contact?<br/><i>Notion Labs, by ContactID</i>"}
    XC -- yes --> X5["⏹ skip — excluded"]
    XC -- "no / not in payload" --> F["🔎 Xero: Find Invoice by ID<br/><i>1 task — authoritative state</i>"]
    F --> N{"invoice found?"}
    N -- no --> X1["⏹ skip"]
    N -- yes --> XC2{"excluded contact?"}
    XC2 -- yes --> X6["⏹ skip — excluded"]
    XC2 -- no --> P{"Status == PAID<br/>and AmountDue == 0?"}
    P -- no --> X2["⏹ skip — <b>part-payment<br/>or not paid at all</b>"]
    P -- yes --> TY{"Type == ACCREC?"}
    TY -- no --> X3["⏹ skip — not a sales invoice"]
    TY -- yes --> R["📇 recipients =<br/>Contact.EmailAddress +<br/>ContactPersons (IncludeInEmails)<br/><i>deduped, case-insensitive</i>"]
    R --> RE{"any recipient?"}
    RE -- no --> X4["⏹ skip — no address in Xero"]
    RE -- yes --> DR{"dryRun?"}
    DR -- yes --> OUT["📄 return composed email<br/><i>nothing sent</i>"]
    DR -- no --> S["📝 Gmail: Create Draft<br/>bcc dennis@work.flowers<br/><i>Dennis sends it himself</i>"]
    S --> OK["✅ confirmation-drafted"]
```

## Cost

**Runs:** one per sales invoice marked paid, about 11 a month (BigQuery
`run_task_estimate`, 2026-11-12 to 2026-12-12: 11 runs, 10 tasks).

| Path | Tasks |
|---|---|
| Skip: no invoice id or number in the payload | 0 |
| Skip: excluded contact (Notion Labs) named in the payload | 0 |
| Skip after the Xero re-read: not found, excluded contact, part-paid, not a sales invoice, no recipient | 1 |
| Paid in full: Xero re-read, Gmail draft | 2 |
| `dryRun` | 1 |

5 runs drafted a confirmation (2 tasks each) and 6 cost nothing. So ~10 tasks a month.

## Why the paid-in-full guard is the point of this migration

The classic Zap went straight from trigger to send. Its body says:

> Thank you for your payment! We're writing to confirm that we've received your payment for invoice
> … Amount Paid: {{CurrencyCode}} {{AmountPaid}}

Nothing checked that the invoice was actually settled. Two ways that goes wrong:

- **A part-payment.** Xero moves `AmountPaid` when *any* payment lands. A customer paying half of a
  SGD 10,000 invoice would have received a confirmation quoting the half they sent — and then no
  confirmation at all when they paid the balance, because by then `AmountPaid` had already been
  confirmed once.
- **The change filter is not reliable on its own.** Zapier's own help text on the trigger's
  *Trigger Preference* field says it is notified of an invoice update almost immediately, but Xero
  takes time to reflect the update in the invoice's History — and that you should choose
  **Detailed** if knowing *what* changed matters to your workflow. This Zap filters on
  `change: paid`, so it matters. The classic Zap left the field unset, which defaults to *as soon as
  possible*. This workflow sets `trigger_preference: "detailed"`, and the code guard means an
  over-delivery is harmless either way.

`Status` and `AmountDue` are both checked because they answer different questions: `Status` is
Xero's own verdict, `AmountDue` is the arithmetic.

## Recipients

The classic Zap's `To` was two fixed mappings —
`invoice.Contact.ContactPersons.ContactPerson.EmailAddress` and `invoice.Contact.EmailAddress`. That
sends an empty recipient when there are no contact persons, and the same address twice when a
contact person shares the contact's address. Its Gmail node carried `has_automatic_issues: true`,
which is consistent with that mapping never having resolved.

Here the list is built and then cleaned: contact address plus every contact person, filtered on
Xero's own `IncludeInEmails` flag, validated as address-shaped, deduped case-insensitively. If
nothing survives, the run skips with a reason rather than mailing nobody.

Note that `IncludeInEmails: false` is respected deliberately — it is the customer's own "don't copy
this person on invoice email" setting, and overriding it would mail someone who asked not to be.

## Verified cases

Re-run these before changing the guard or the body. A manual run takes
`{"InvoiceID": "<guid or INV-nnnn>", "dryRun": true}` and returns the composed email **without
sending**.

| Case | Invoice | Result |
| --- | --- | --- |
| Not settled in full | INV-0077 — AUTHORISED, USD 7,398.17 due | ⏹ skipped, `invoice is not paid in full`. No email. The exact case the classic Zap had no defence against. |
| Settled in full (dry run) | INV-0075 — PAID, SGD 6,300.00, fully paid 2026-07-16 | 📄 composed: *Payment Received - Invoice INV-0075*, to `ap.scw@securecodewarrior.com`, bcc `dennis@work.flowers`, body carrying `SGD 6,300.00`, `Payment Date: 2026-07-16`, `Reference: PO944`. |

The draft step uses the same `draft_v2` action and input shape as
[`xero-overdue-invoice-to-gmail-reminder`](../xero-overdue-invoice-to-gmail-reminder/), whose call
succeeded for real (`bcc` is a list input on `draft_v2` too). The first real confirmation shows up in
Drafts, which makes it self-verifying.

## Cutover

The classic Zap had **both** its trigger and its Gmail node `paused: true` — it was entirely off and
had never sent a confirmation. **Turn it off (or delete it) rather than unpausing it**, or both it
and this workflow will email the customer.

Because it never ran, going live here is a genuine behaviour change: invoices marked paid from now on
will produce customer-facing email that previously did not exist. Nothing is back-mailed — the trigger
is a REST hook subscription (not a poll; confirmed via `get-workflow`, whose live claim carries a
`webhook_url`), so it only receives events from the moment it's claimed onward, with no backlog
delivered. Invoices settled before now are therefore not confirmed, which is the right outcome.

## Body changes

The wording, the `Hi team,` opening and the `workFlowers Team` sign-off are verbatim from the classic
Zap. Only rendering changed:

| Field | Classic | Now |
| --- | --- | --- |
| Payment Date | `2026-07-16T00:00:00` (raw `FullyPaidOnDateString`) | `2026-07-16` |
| Amount Paid | raw float, could render `7398.170000000001` | `7,398.17` |
| Reference | dangling `- Reference:` when empty | line dropped |

## Maintainer notes

- **`new Date()` is unusable in workflow code.** The durable runtime runs the body in GUARDED mode
  and throws `DeterminismViolation: Non-deterministic API "new Date()" called` on the *constructor* —
  including `new Date(ms)`, which is perfectly deterministic. The first published version of this
  workflow failed at run time on exactly that. Dates are converted with integer civil-from-days
  arithmetic in `isoDateFromEpochMs`, checked against native `Date` across a 50,000-day sweep plus
  2000-02-29 and 2100-02-28.
- **A PAID invoice's `FullyPaidOnDate` has no `…String` twin.** It arrives as
  `/Date(1784160000000+0000)/`. The `.NET`-date branch in `toIsoDate` is load-bearing, not defensive
  — that is how the `new Date()` fault was found.
- **Xero's per-invoice contact snapshot is inconsistent.** The same contact (Secure Code Warrior
  Limited, identical `UpdatedDateUTC`) returned `ContactPersons: [{Jaap Singh}]` on INV-0077 and
  `ContactPersons: []` on INV-0075. A confirmation can therefore reach fewer people than a reminder
  for the same customer. `Contact.EmailAddress` is always present, so nobody is missed entirely;
  reading the contact separately would cost another task and was not judged worth it.
- **Only the invoice id is taken from the trigger payload.** Everything the email says is read back
  from Xero, so the workflow does not depend on the trigger's field naming — which is what let it be
  built and tested without a sample trigger delivery.
- **A repeat confirmation is possible but unlikely.** Nothing records which invoices have been
  confirmed. Part-payments are absorbed by the guard, but a payment applied to an already-PAID
  invoice (an overpayment, or a credit note re-allocated onto it) would confirm twice. A Zapier Table
  keyed on invoice id would close it at no task cost if it ever happens.
- **Cost:** 1 task per delivery for the Xero read, plus 1 for the draft. The classic Zap spent 1 (the
  send). The extra read is the price of not telling a customer their invoice is settled when it is
  not.

## Files

| File | Purpose |
| --- | --- |
| [`workflow.ts`](workflow.ts) | The durable source, as published |
| [`zap.json`](zap.json) | Deployment metadata: workflow + version ids, trigger config, connections, verified cases |
| [`package.json`](package.json) | Pinned dependency versions |
