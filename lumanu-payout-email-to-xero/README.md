# Lumanu Payout Email → Xero

Durable workflow (trigger **`search`**, Gmail *New Email Matching Search*, `GoogleMailV2CLIAPI@2.14.0`)
that records each Lumanu payout in the Xero bank account **Lumanu USD**.

Notion pays the setup-session invoices through Lumanu, and Lumanu deprecated its Xero bank feed in
December 2026. So Lumanu USD is a manual account with no feed, and this Zap is what puts the money in
it, from the email Lumanu sends for every payout:

> **Notion - Setup Sessions just paid you $X with Lumanu!**
> Payment from Notion - Setup Sessions · Description *Lumanu Payout: Company Flow Pte. Ltd. (Nov 1 - 30 2026)* ·
> Status *Paid* · Payment to *Company Flow Pte. Ltd.* · Invoice Number *<Lumanu's number>*

## What it does

1. **Trigger**: Gmail search `from:lumanu.com subject:"paid you"`, one run per email.
2. **Parse the email** (plain code, free). Payer, amount (subject and *Total* must agree), description,
   *Status* (must be `Paid`), *Payment to* (must be Company Flow Pte. Ltd.) and Lumanu's invoice
   number. The date is the email's date in Singapore time. Other Lumanu mail skips; a payout email that
   can't be read in full **throws**, so a payout is never dropped in silence.
3. **Map the payer to a Xero contact** from `PAYERS` in `workflow.ts`. An unknown payer **throws**: add it
   to `PAYERS` and re-run.
4. **Skip a repeat** (free): look up Lumanu's invoice number in the **Lumanu Payouts Recorded** Table.
5. **Find an approved sales invoice to that contact for exactly that amount, in USD** (1 task per check).
   If two match, the one dated on the payout period's last day wins.
   - **None yet** (the month's invoice is raised as a draft after the month ends, so a payout often
     arrives first): the run **waits a day and checks again**, up to 60 checks. The waits are free. Once
     the invoice is approved, the next check finds it. After 60 checks with nothing, the run **throws**:
     approve the invoice and re-run the payout.
   - **Several that the date can't tell apart**: the run **throws** at once, since waiting won't help.
     Record that payment by hand.
6. **Pay the invoice** (1 task) from Lumanu USD, reference `Lumanu <invoice number>`, which marks it paid.
7. **Record the row** in the Table (free), only after Xero accepted the payment.

**Why not a prepayment:** the first version held an early payout as a Receive Prepayment coded 2100
Unearned Revenue. Xero's API refuses that in a foreign-currency account (`multicurrency prepayments are
currently not supported`, first live run, 2026-12-11), and Lumanu USD is USD in an SGD organisation. A plain
Receive Money was also ruled out: the setup-session invoice is what books the revenue per session type and
prices the consultants' bills (`drive-screenshot-to-xero-sales-invoice`), so receiving the money
separately would count the revenue twice. Dennis chose waiting for the invoice on 2026-12-11.

The payment is created **unreconciled** (`IsReconciled: false`): Dennis reconciles them himself in Xero.
Xero's API can't create bank statement lines (that's the partner-only Bank Feeds API), so what appears is an
unreconciled account transaction, not a line in the Reconcile tab; that tab only fills from an imported
statement, where these entries show up as matches.

The payment sends an `Idempotency-Key` (`lumanu-<invoice number>-payment`), so a step retried after its
write landed doesn't create a second record.

```mermaid
flowchart TD
    T["📧 Gmail: New Email Matching Search<br/><i>from:lumanu.com subject:'paid you'</i>"] --> E{"empty ping?"}
    E -- yes --> X0["⏹ skip"]
    E -- no --> P{"Lumanu payout email?"}
    P -- "other Lumanu mail" --> X1["⏹ skip"]
    P -- "payout, unreadable" --> ERR["🛑 throw"]
    P -- yes --> K{"payer in PAYERS?"}
    K -- no --> ERR2["🛑 throw: add the payer"]
    K -- yes --> TB{"Lumanu invoice no. in<br/>Lumanu Payouts Recorded?<br/><i>free</i>"}
    TB -- yes --> X2["⏹ skip: already recorded"]
    TB -- no --> Q["🔎 Xero: approved USD sales invoices<br/>for the contact <i>(1 task)</i>"]
    Q --> M{"one with AmountDue = payout?"}
    M -- yes --> PAY["💸 Xero: payment on that invoice<br/>from Lumanu USD <i>(1 task)</i>"]
    M -- none --> W{"60 checks done?"}
    W -- no --> D["⏳ wait 1 day <i>(free)</i>"] --> Q
    W -- yes --> ERR3["🛑 throw: approve the invoice, re-run"]
    M -- ambiguous --> ERR4["🛑 throw: record by hand"]
    PAY --> R["📋 Table row (free)"]
```

## Cost

| Path | Tasks |
| --- | --- |
| Invoice already approved when the email arrives | 2 (invoice read + payment) |
| Invoice approved N days later | N + 2 (one read a day, then the payment) |
| No invoice after 60 checks | 60, then the run throws |
| Repeat email, non-payout Lumanu mail, ping | 0 |

About one payout a month (Notion pays monthly). Approving the invoice within a few days of the payout keeps
it to a handful of tasks a month. The Gmail poll is free.

## Side effects to know about

- **Paying a Notion invoice fires `xero-invoice-paid-to-gmail-confirmation`**, which emails Notion's
  contact a payment confirmation, exactly as when the invoice was paid from Aspire before.
- A payment on an invoice is not a bank transaction in Xero's API, so `xero-bank-transactions-to-zapier-table`
  does not fire on it.
- The email has no PDF, so `gmail-attachments-to-drive-by-type` does not fire.
- **Withdrawals are not handled.** Moving money out of the Lumanu wallet to a bank account is a transfer
  between Lumanu USD and that account. Record it in Xero by hand until Lumanu's withdrawal email is known.

## Maintaining

- **New payer through Lumanu**: add `"<payer name as Lumanu prints it, lower-cased>": { contactId, contactName }`
  to `PAYERS`. The first such payout throws until then; re-run it after the PR merges.
- **Lumanu USD is manual**: if you later import a statement, these entries match its lines.
- Tests: `npm test` (34 offline assertions over the first real payout email in `fixtures/`, with its amount and invoice number changed, the ping shapes from
  the shared rules, the date handling and the invoice matching). Type-check: `npm run build` after
  installing the pinned deps.

## Verified cases

| Email | Expected |
| --- | --- |
| 2026-12-11, first payout from Notion - Setup Sessions (Nov 1-30 2026) | Parses offline. Run live once on the first version: no November invoice existed, and Xero refused the prepayment (`multicurrency prepayments are currently not supported`). Nothing was written, which led to the wait-for-invoice design. To be re-run once the November invoice is approved. |
