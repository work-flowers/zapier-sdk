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
5. **Find an approved sales invoice to that contact for exactly that amount, in USD** (1 task). If two
   match, the one dated on the payout period's last day wins.
6. **Write to Xero** (1 task), into Lumanu USD, reference `Lumanu <invoice number>`:
   - **Invoice found**: a payment against it, which marks it paid.
   - **No invoice found** (not raised or not approved yet, or ambiguous): a **Receive Prepayment** from the
     contact, coded **2100 Unearned Revenue**, `NoTax`. When the invoice is approved, allocate the
     prepayment to it in Xero (contact → Prepayments → Allocate). Dennis chose this over a plain
     Receive Money on 2026-12-11, so revenue isn't counted twice once the month's invoice is raised.
7. **Record the row** in the Table (free), only after Xero accepted the write.

Both writes are created **unreconciled** (`IsReconciled: false`): Dennis reconciles them himself in Xero.
Xero's API can't create bank statement lines (that's the partner-only Bank Feeds API), so what appears is an
unreconciled account transaction, not a line in the Reconcile tab; that tab only fills from an imported
statement, where these entries show up as matches.

Both Xero writes send an `Idempotency-Key` (`lumanu-<invoice number>-payment` or `-prepayment`), so a
step retried after its write landed doesn't create a second record.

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
    M -- "none / ambiguous" --> PRE["💸 Xero: Receive Prepayment<br/>Lumanu USD · 2100 Unearned Revenue <i>(1 task)</i>"]
    PAY --> R["📋 Table row (free)"]
    PRE --> R
```

## Cost

| Path | Tasks |
| --- | --- |
| Payout recorded (invoice paid or prepayment) | 2 (invoice read + write) |
| Repeat email, non-payout Lumanu mail, ping | 0 |

About one payout a month (Notion pays monthly), so ~2 tasks a month. The Gmail poll is free.

## Side effects to know about

- **Paying a Notion invoice fires `xero-invoice-paid-to-gmail-confirmation`**, which emails Notion's
  contact a payment confirmation, exactly as when the invoice was paid from Aspire before. A prepayment
  does not; allocating it later in Xero marks the invoice paid and does.
- **A prepayment is a new Xero bank transaction**, so `xero-bank-transactions-to-zapier-table`'s poller
  mirrors it into the Xero Bank Transactions Table (free). A payment on an invoice is not a bank
  transaction in Xero's API, so nothing else fires on it.
- The email has no PDF, so `gmail-attachments-to-drive-by-type` does not fire.
- **Withdrawals are not handled.** Moving money out of the Lumanu wallet to a bank account is a transfer
  between Lumanu USD and that account. Record it in Xero by hand until Lumanu's withdrawal email is known.

## Maintaining

- **New payer through Lumanu**: add `"<payer name as Lumanu prints it, lower-cased>": { contactId, contactName }`
  to `PAYERS`. The first such payout throws until then; re-run it after the PR merges.
- **Lumanu USD is manual**: if you later import a statement, these entries match its lines.
- Tests: `npm test` (33 offline assertions over the first real payout email in `fixtures/`, with its amount and invoice number changed, the ping shapes from
  the shared rules, the date handling and the invoice matching). Type-check: `npm run build` after
  installing the pinned deps.

## Verified cases

| Email | Expected |
| --- | --- |
| 2026-12-11, first payout from Notion - Setup Sessions (Nov 1-30 2026) | Parses offline. No November invoice existed in Xero yet, so a live run would record a prepayment dated 2026-12-11. It arrived before this Zap existed, so it has to be recorded by hand or fed to the Zap once with `trigger-workflow`. |
