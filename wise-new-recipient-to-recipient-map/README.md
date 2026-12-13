# New Wise recipient → Wise Recipient Map

When a new recipient appears in Wise, this Zap adds a row for it to the **Wise Recipient Map**
Zapier Table (`01M9KK2SXHW7TT2WR8QGG6QVQD`), the hand-kept table that
[`xero-bill-approved-to-wise-transfer`](../xero-bill-approved-to-wise-transfer/) uses to decide which
recipient pays which Xero contact. The Wise side is filled in (recipient id, name, currency) and the
**Xero contact is left blank** for Dennis to fill.

Why: a vendor with no map row is skipped silently by the transfer Zap, which is right for card
subscriptions and payroll but wrong for a vendor who was just set up in Wise. Now every new recipient
lands in the map as a to-do, so it can't be forgotten.

A row with a blank Xero Contact ID matches no bill (the transfer Zap looks rows up by contact id), so
nothing is paid from it until it is completed. Nothing here creates, edits or reads anything in Wise
beyond the trigger's list call.

## Flow

```mermaid
flowchart TD
    T["⚡ API by Zapier · New Item From API<br/>GET /v2/accounts every 15 min · new id · free"] --> E{"empty ping?"}
    E -- yes --> S0["⏹ skip"]
    E -- no --> P{"a recipient?"}
    P -- "no numeric id / no currency" --> X1["❌ throw"]
    P -- "own account · inactive · other profile ·<br/>id ≤ floor (existed before this Zap)" --> S1["⏹ skip"]
    P -- yes --> M["🔎 Wise Recipient Map<br/>by Wise Recipient ID · free"]
    M -- "already there" --> S2["⏹ skip"]
    M -- new --> W["📝 add row: Currency, Wise Recipient ID + Name, Notes<br/>Xero Contact blank · free"]
    W --> D["✍️ Dennis fills in the Xero contact"]
```

## Completing a logged row

The Notes column says what was logged and what's missing. To have the transfer Zap pay with it:

1. Fill in **Xero Contact ID** (the contact's id from its Xero URL) and **Xero Contact Name**.
2. **Currency** is pre-set to the currency the recipient receives. If the vendor's bills come in a
   different currency (a USD bill paid into an SGD account), set Currency to the bill currency and
   **Pay Out Currency** to the recipient's currency.
3. If the recipient isn't for paying bills (a one-off, a refund, a personal payee), delete the row.

## Trigger

API by Zapier's *New Item From API* poller on the `Wise - workFlowers` connection:

- `GET https://api.wise.com/v2/accounts?profileId=80913588&size=20`: active recipients, newest first,
  in `content`.
- **Response filter** trims each recipient to `id, profileId, name, currency, country, type, active,
  ownedByCustomer, summary` (Wise's "SGD account ending in 0001"). Account numbers, emails and
  addresses are dropped before they reach Zapier's run history. If Zapier ever refuses the filter,
  `.content` works too: the code also reads Wise's raw shape.
- **Dedupe key** `.id`, so each recipient fires once.
- `_zap_polling_interval_minutes: 15`.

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
- Every run, logged or skipped: **0 tasks** (Zapier Tables only).
- Volume: a handful of new recipients a month.

## Maintainer notes

- Repo rule 5 does not apply: no Notion pages are created.
- Tests: `node recipient.test.mjs` (Node ≥ 23, or 22 with `--experimental-strip-types`).
