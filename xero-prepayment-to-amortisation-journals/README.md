# xero-prepayment-to-amortisation-journals

Annual (or multi-month) subscriptions are paid to **620 Prepayments** in Xero and released to expense one month at a time by manual journal (Dr expense, Cr 620). This Zap writes those journals as soon as the payment shows up in Xero, so nobody has to build twelve journals by hand.

Three deployments share `workflow.ts`:

| Deployment | Trigger | What it does |
| --- | --- | --- |
| `poll-bank-transactions` | Xero *New Bank Transaction*, every 15 min | A card payment (Spend Money) with a 620 line |
| `poll-bills-authorised` | Xero *New Bill*, AUTHORISED, every 15 min | A bill or an expense claim (a bill from contact *Dennis Chiuten*) with a 620 line |
| `notion-approved` | Notion *Updated Properties*, Status on **Prepayment Schedules** | A review row Dennis set to **Approved** |

```mermaid
flowchart TD
  A[Xero bank transaction / bill] --> B{620 line? SPEND or ACCPAY,<br/>updated since 2026-12-17?}
  B -- no --> S0[skip, 0 tasks]
  B -- yes --> C{Already in<br/>Prepayments Processed?}
  C -- yes --> S0
  C -- no --> D{Vendor Map match,<br/>SGD, amount near usual?}
  D -- yes --> E[POST /ManualJournals<br/>12 journals, POSTED] --> F[Processed row: posted] --> G[Slack DM to Dennis]
  D -- no --> H[Notion row: Needs review] --> I[Processed row: review] --> J[Slack DM with link]
  H -.-> K[Prepayment Schedule Agent<br/>reads receipt, fills account/period,<br/>Status = Proposed]
  K -.-> L[Dennis checks, Status = Approved]
  L --> M[Fresh page read] --> N[POST /ManualJournals] --> O[Processed row + Vendor Map row if ticked] --> P[Row: Journals created]
```

## Data

- **Prepayment Vendor Map** (Zapier Table `01MA176FS7ZC8XRK9406MW4YZH`): `Match` (lowercase text found in the Xero contact name or a 620 line description; the longest match wins), `Vendor`, `Expense Account`, `Months`, `Release Day` (`month-end` or `payment-day`), `Typical Amount SGD`, `Notes`. Seeded on 2026-12-17 from the release journals posted since Oct 2025. Edit it by hand to add a vendor, change an account or retire one. A row without `Typical Amount SGD` skips the amount check.
- **Prepayments Processed** (Zapier Table `01MA176HF6KD5E105TJZ4K4PXA`): one row per Xero payment, keyed on its id. Delete a row to let the Zap handle that payment again.
- **Prepayment Schedules** (Notion data source `43991b07-11ac-814a-b162-000b58b76a71`, in the Database Wiki): the review queue. Status goes *Needs review* → *Proposed* (agent) → *Approved* (Dennis) → *Journals created* (this Zap), or *Skipped*.

## Schedule rules

- Amount = the 620 lines net of tax (tax-inclusive lines lose their `TaxAmount`). Foreign currency is converted at the transaction's own `CurrencyRate` and always goes to review, since 620 holds what Xero booked in SGD.
- Equal monthly amounts in whole cents, with the rounding in the last month (249.66 over 12 = 11 × 20.81 + 20.75).
- `month-end`: the first release is the last day of the payment's month, then each month-end. `payment-day`: the payment date, then the same day each month (clamped in short months). This copies how each vendor was done by hand.
- Journals are posted (`Status: POSTED`), including future-dated ones, so nothing needs doing each month. A wrong one can only be voided, not deleted.
- Each journal carries a `Url` back to the Xero payment and a narration like `Vendor prepayment release - Jan 2027 (2/12) - INV-123`.

## What goes to review

Unmapped vendor; a match on two vendor rows that book differently; any non-SGD payment; an amount more than 25% away from the vendor's usual (plan or seat change); a non-positive amount; a map row with an unusable account, months or release day. The review row is prefilled from the map row (if any), otherwise 12 months, month-end, and `Add to vendor map` ticked.

## Prepayment Schedule Agent

A Notion Custom Agent (built through Dennis's Notion agent) triggered by a new Prepayment Schedules row. It looks for the receipt or invoice (mail, Notion, the Subscriptions database), then fills `Expense account`, `Months`, `First release`, `Release day`, `Match text` and `Add to vendor map`, explains its reasoning and evidence in one page comment, and sets Status to *Proposed*. Reply to that comment to have it change something. It never sets *Approved*. Only Dennis does, and that is what posts the journals.

## Guards

- **Start floor**: payments whose `UpdatedDateUTC` is before 2026-12-17 are skipped. Everything before then was journalled by hand.
- **Dedupe**: the Processed Table (free) and Xero's `Idempotency-Key: prepay-<payment id>`, which replays the first response for a repeat, so a retried step or a twice-delivered Notion edit can't post the schedule twice.
- **Approval**: the page is re-read before posting, and the row must have a positive SGD amount, a 3-4 digit account other than 620, whole months 1-60, a first release date and a release day. Otherwise the run throws with the list of problems; fix the row and set Approved again.
- Not handled: refunds or cancellations of a prepaid plan (void the remaining journals by hand), and payments split across 620 and another account (only the 620 part is released, which is correct).

## Cost

| Path | Tasks |
| --- | --- |
| Bank transaction or bill without a 620 line, transfer, before the floor, already handled | 0 |
| Known vendor | 2 (journals POST, Slack DM) |
| Review | 2 (Notion row, Slack DM) |
| Approval | 3 (page read, journals POST, page update) |
| Any other Status change | 0 |

About 2-4 annual renewals a month (28 vendors in the map) → roughly 6-15 tasks a month. The pollers and the Notion trigger are free; the pollers make ~192 Xero API calls a day between them, well inside the 5,000/day limit.

## Testing

`npm install && npm run build && npm test` (offline; the fixtures are made up). A manual run with `{"dryRun": true, "payload": <Xero or Notion trigger item>}` computes everything and writes nothing (it reads the two Tables, which is free, and on a Notion payload the page, 1 task).
