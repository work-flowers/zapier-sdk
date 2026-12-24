# New Wise recipient → Wise Recipient Map

When a new recipient appears in Wise, this Zap adds a row for it to the **Wise Recipient Map**
Zapier Table (`01M9KK2SXHW7TT2WR8QGG6QVQD`), the hand-kept table that
[`xero-bill-approved-to-wise-transfer`](../xero-bill-approved-to-wise-transfer/) uses to decide which
recipient pays which Xero contact. The Wise side is filled in (recipient id, name, currency), and the
**Xero contact is pre-filled** when exactly one Xero contact has the recipient's email, or failing that
its company email domain. Otherwise the contact is left blank for Dennis to fill, and a **Slack alert
goes to #finance** with the reason and a link to the table.

Why: a vendor with no map row is skipped silently by the transfer Zap, which is right for card
subscriptions and payroll but wrong for a vendor who was just set up in Wise. Now every new recipient
lands in the map as a to-do, so it can't be forgotten.

A row with a blank Xero Contact ID matches no bill (the transfer Zap looks rows up by contact id), so
nothing is paid from it until it is completed. A **pre-filled** row is live as soon as it is written:
the transfer Zap still checks the recipient's currency against each bill, and still only prepares an
unfunded transfer that Dennis approves in Wise, but check a matched row when it appears. Nothing here
writes to Wise or Xero.

## Flow

```mermaid
flowchart TD
    T["⚡ API by Zapier · New Item From API<br/>GET /v2/accounts every minute · new id · free"] --> E{"empty ping?"}
    E -- yes --> S0["⏹ skip"]
    E -- no --> P{"a recipient?"}
    P -- "no numeric id / no currency" --> X1["❌ throw"]
    P -- "own account · inactive · other profile ·<br/>id ≤ floor (existed before this Zap)" --> S1["⏹ skip"]
    P -- yes --> M["🔎 Wise Recipient Map<br/>by Wise Recipient ID · free"]
    M -- "already there" --> S2["⏹ skip"]
    M -- new --> H{"recipient has an email?"}
    H -- no --> W
    H -- yes --> X["🌐 Xero GET /Contacts (summary, all) · 1 task"]
    X --> C{"one active contact with the same email?<br/>else one with the same company domain?"}
    C -- yes --> W2["📝 add row with Xero Contact ID + Name · free"]
    C -- "none / several / read failed" --> W["📝 add row, Xero Contact blank · free"]
    W2 --> D2["👀 Dennis checks the match"]
    W --> A["💬 #finance alert with a link to the table · 1 task"]
    A --> D["✍️ Dennis fills in the Xero contact"]
```

## Matching the Xero contact

1. **Exact email**, case-insensitive, against every active Xero contact's email.
2. **Company domain** of that email, if no contact has it exactly. Skipped for personal providers
   (`gmail.com`, `outlook.com`, `icloud.com`, …) and for `work.flowers`, where a shared domain says
   nothing about who the payee is.
3. Two or more candidates at a stage is **no match**: the contact stays blank and Notes names the
   candidates. Archived contacts are ignored.

Xero has no domain field, so both stages read the contact's email. Coverage checked on 2026-12-13
across the vendors billed since June: Vanta and Beaver Guild carry exactly the email their Wise
recipient has; Ernest, Seth Lee, Nasri and Lantern Labs have emails (mostly personal, so exact-only);
Eugene Thuraisingam, Brilliant Color, Private Venue, Slack, Xero and MyRepublic have none. Filling in a
vendor's email in Xero is what makes the next match work.

## Completing a logged row

The Notes column says what was logged and what's missing. To have the transfer Zap pay with it:

1. If the contact was matched, check it (Notes says how). Otherwise fill in **Xero Contact ID** (the
   contact's id from its Xero URL) and **Xero Contact Name**.
2. **Currency** is pre-set to the currency the recipient receives. If the vendor's bills come in a
   different currency (a USD bill paid into an SGD account), set Currency to the bill currency and
   **Pay Out Currency** to the recipient's currency.
3. If the recipient isn't for paying bills (a one-off, a refund, a personal payee), delete the row.

## Trigger

API by Zapier's *New Item From API* poller on the `Wise - workFlowers` connection:

- `GET https://api.wise.com/v2/accounts?profileId=80913588&size=20`: active recipients, newest first,
  in `content`.
- **Response filter** trims each recipient to `id, profileId, name, email, currency, country, type,
  active, ownedByCustomer, summary` (Wise's "SGD account ending in 0001"). Account numbers and
  addresses are dropped before they reach Zapier's run history; the email is kept for the match. If Zapier ever refuses the filter,
  `.content` works too: the code also reads Wise's raw shape.
- **Dedupe key** `.id`, so each recipient fires once.
- Polls at the default of about once a minute; Wise allows 1,000 requests a minute.

## The #finance alert

Posted as the Slack bot through `Slack @dennis (Work.Flowers)` to `#finance` (`C08GRA41E1J`, private),
only when no Xero contact matched (no email, no match, several candidates, or the Xero read failed):

> :bank: New Wise recipient **ACME PTE. LTD.** (SGD, SGD account ending in 0001) has no Xero contact in
> the [Wise Recipient Map](https://tables.zapier.com/app/tables/t/01M9KK2SXHW7TT2WR8QGG6QVQD): no Xero
> contact has ar@acme.com.sg or an @acme.com.sg email. Fill in its Xero Contact ID (and Name) so
> approved SGD bills are paid with it, or delete the row if it isn't for bills.

A failed post is logged, not thrown: the row is already written and its Notes say the same.

## Limits

- **Wise-account (Wise-to-Wise) recipients never appear**: Wise hides them from the recipients list
  (found 2026-12-11). Map those by hand.
- **First poll.** Recipients with an id at or below `RECIPIENT_ID_FLOOR` (`1676972980`, the newest on
  2026-12-13) are skipped, so enabling the Zap can't dump the existing, deliberately unmapped
  recipients into the map. Wise ids only grow. Already-mapped recipients are skipped by the map
  lookup anyway.
- A recipient added to the map by hand before the poll sees it is skipped (matched on Wise Recipient
  ID). One added to the map *after* the Zap logged it gets a second row: delete one.
- A recipient deleted in Wise leaves its row in place. Delete the row too.

## Cost

- Trigger polls: free (≈96 Wise API calls a day, no Zapier tasks).
- Skipped runs (old, own, inactive, already mapped): **0 tasks**.
- A new recipient: **1 task** for the Xero contact list (one call for all ~130 contacts; skipped when
  the recipient has no email), plus **1 task** for the #finance Slack alert when no contact matched.
  So 1 task on a match, 1–2 without. Tables are free.
- Volume: a handful of new recipients a month, so a few tasks a month. Xero: one call per new recipient.

## Maintainer notes

- Repo rule 5 does not apply: no Notion pages are created.
- Tests: `node recipient.test.mjs` (Node ≥ 23, or 22 with `--experimental-strip-types`).
