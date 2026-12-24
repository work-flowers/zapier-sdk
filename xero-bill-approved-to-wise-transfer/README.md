# Xero bill approved → Wise transfer

When a bill is approved in Xero (status **AUTHORISED**, "Awaiting Payment"), this Zap prepares the
matching **Wise transfer**, in the **bill's own currency**, for the **amount due**, to the vendor's
**existing** Wise recipient, with the bill number as the reference. It does **not** fund it: the
transfer waits in Wise until Dennis pays it, so a person still approves every payment.

It exists to stop hand-keying errors when paying bills, like a bill that was paid in USD when it was
due in SGD. The currency and amount come straight off the approved bill, and the recipient's
own currency is checked against the bill's before anything is created.

> **History.** A much larger version was designed in July–August 2026 (bank details read off invoice
> PDFs, recipients created automatically) and shelved on 2026-08-12 as *"too complicated and
> susceptible to errors"*. This rebuild (2026-12-11) drops all of that: **recipients are made by hand
> and never created or edited here**, and a hand-kept Table says which recipient pays which contact.
> [`payment-details-design.md`](payment-details-design.md) is the old design record; its verified Wise
> facts (profile id, PayNow-heavy recipients, the trigger firing on approval, no payment approvals
> configured) still hold.

## Flow

```mermaid
flowchart TD
    T["⚡ Xero bill, status = authorised<br/>polled every 15 min · free"] --> E{"empty ping?"}
    E -- yes --> S0["⏹ skip"]
    E -- no --> P{"approved bill with<br/>readable amount + currency?"}
    P -- "not a bill / not AUTHORISED" --> S1["⏹ skip"]
    P -- "unreadable money fields" --> X1["❌ throw"]
    P -- yes --> G{"nothing due · part-paid ·<br/>updated > 7 days ago?"}
    G -- yes --> S2["⏹ skip"]
    G -- no --> D["🔎 Wise Transfers from Bills<br/>by Xero Invoice ID · free"]
    D -- "already prepared" --> S3["⏹ skip"]
    D -- new --> M["🔎 Wise Recipient Map<br/>contact + bill currency · free"]
    M -- "no row / blank recipient" --> S4["⏹ skip — pay by hand"]
    M -- "two rows" --> X2["❌ throw — fix the map"]
    M -- "one recipient" --> R["🌐 Wise GET recipient · 1 task"]
    R --> C{"bank recipient: active · not ours ·<br/>receives the bill's currency (or the row's<br/>Pay Out Currency) · our profile?<br/>(Wise account: unreadable, skip)"}
    C -- no --> X3["❌ throw — no transfer"]
    C -- yes --> Q["🌐 Wise quote · 1 task<br/>receive the bill's amount, or (Pay Out Currency)<br/>send the bill's amount and convert"]
    Q --> QC{"quote = bill currency, amount,<br/>payout currency, recipient?<br/>Wise account → payOut BALANCE?"}
    QC -- no --> X4["❌ throw — no transfer"]
    QC -- yes --> W["🌐 Wise transfer · UNFUNDED · 1 task<br/>customerTransactionId = Xero InvoiceID<br/>reference = bill number"]
    W --> L["📝 record row · free"]
    L --> F["✅ Dennis funds it in Wise"]
```

## The Wise Recipient Map

Zapier Table `01M9KK2SXHW7TT2WR8QGG6QVQD`, one row per **Xero contact + currency**:

| Column | Meaning |
| --- | --- |
| Xero Contact ID | the bill's `Contact.ContactID` |
| Xero Contact Name | for humans only |
| Currency | the bill currency this row pays (`SGD`, `USD`, …) |
| Wise Recipient ID | the numeric Wise recipient id; blank = not picked yet |
| Pay Out Currency | blank = the bill's currency. Set it only when the recipient receives another currency (a USD bill to an SGD-only account) |
| Wise Recipient Name, Notes | for humans only |

- **No row** for a contact means it isn't paid by Wise transfer (card subscriptions, payroll), so the
  Zap does nothing. That is the common case and costs nothing.
- A contact paid in two currencies needs **two rows**, one per currency, each pointing at a recipient
  that receives that currency. A bill in a currency with no row is skipped and has to be paid by hand.
- Two rows for the same contact and currency is an error, never a guess.
- **Pay Out Currency converts, and only where a row says so.** The bill's exact amount is *sent* from
  the same-currency balance (USD bills from USD), and Wise's fee and rate come out of it: the payee
  receives the converted remainder. The recipient must receive the Pay Out Currency, and the quote
  must send exactly the bill's amount in the bill's currency. Only SGD and USD bills can convert,
  since those are the balances we hold. The payee should agree to carry the rate and the fee first.
  First used for a contractor billing in USD whose business account takes only SGD (Dec 2026).
- Zapier Tables can't blank a field through the API (an empty value is ignored), so to stop paying a
  row, delete it rather than clearing its Wise Recipient ID.
- To add a vendor: create the Wise recipient by hand (or ask Claude to create it through the Zapier
  MCP). [`wise-new-recipient-to-recipient-map`](../wise-new-recipient-to-recipient-map/) then adds
  its row within a couple of minutes, with the Xero contact matched by email where it can: check it, or
  fill it in. Wise-to-Wise recipients
  aren't listed by Wise, so add those rows by hand.

Pre-filled on 2026-12-11 from the last six months of bills: contacts with exactly one matching
recipient got it; contacts with two candidates were left blank with the candidates in Notes, for
Dennis to pick.

## Guards

- **Currency.** A bank-account recipient is read live from Wise and must receive the bill's currency,
  be active, belong to our business profile (`80913588`), and not be one of our own accounts. A
  **Wise-account** recipient (Wise-to-Wise, paid into the payee's Wise balance) can't be read through
  the API (Wise answers 401) and takes any currency, so for those the quote must come back with
  `payOut: BALANCE`. Either way the quote must be for exactly the bill's currency, amount and mapped
  recipient. A mismatch throws and creates nothing. Most contractors are paid this way, and the same
  recipient id can have one row per currency.
- **Duplicates.** The `Wise Transfers from Bills` Table (`01M9KK2VJ9G65K9XFQYN2RWK2F`) is checked
  first. Behind it, the Xero `InvoiceID` (already a UUID) is sent as Wise's `customerTransactionId`,
  so Wise itself refuses a second transfer for the same bill.
- **First poll.** A bill last updated more than 7 days ago is skipped, so enabling the Zap can't
  prepare transfers for bills approved (and probably paid) long ago.
- **Part-paid bills** are skipped: pay the remainder by hand.
- **Source currency.** SGD and USD bills are quoted from the same-currency balance; anything else
  converts from SGD. A row with a Pay Out Currency always sends from the bill's currency. The quote sends `payIn: "BALANCE"` and `preferredPayIn: "BALANCE"` (the second puts the balance first in the quote's payment options; `payIn` alone left the funding screen defaulting to PayNow), so Wise suggests the balance as the funding source and shows the balance price; without it Wise assumes a bank transfer and shows a higher fee (it re-prices if the balance is used anyway). Dennis can still choose how to fund it in Wise.
- **Reference** is the bill number, cleaned to letters, digits, space, `-`, `.` and `/`, and cut to 18
  characters, which every rail we use accepts. A bill without a number gets `Bill <first 8 of its id>`.

Nothing writes back to Xero. The transfer lands on the Wise bank feed with the bill number as its
reference, which is what reconciles it against the bill.

## Cost

- Polls: free. Skips (no map row, stale, duplicate, not a bill): **0 tasks**.
- A prepared transfer: **3 tasks** (recipient read, quote, transfer).
- Volume: about 5–10 transfer-paid bills a month in the second half of 2026 (contractors, a few vendors,
  expense claims), so roughly **15–30 tasks a month**.
- Xero: one 15-minute poller is ~96 calls a day against the tenant's 5,000.

## Before enabling

The Zap is created **disabled** (`enable_on_publish: false`).

1. Check the pre-filled rows and fill in the blanks you want automated.
2. Confirm **Wise → Settings → Payment approvals** is still empty. Approvals configured on wise.com
   block API transfer creation (`Quote cannot be accepted with this request due to missing approval`).
3. Enable it, approve one real bill for a mapped contact, and check the transfer in Wise
   (currency, amount, recipient, reference) before funding it.

## Maintainer notes

- `POST /v1/transfers` with this token was not exercised before the first live run. Quote creation and
  recipient reads were verified on 2026-12-11.
- Wise errors are thrown with Wise's own message (for example a corridor that needs a
  `transferPurpose`), so a red run says what Wise wanted.
- Repo rule 5 does not apply: no Notion pages are created.
- Tests: `node bill.test.mjs` (Node ≥ 23, or 22 with type stripping) covers parsing, the map pick, the
  live-recipient check and the reference.
