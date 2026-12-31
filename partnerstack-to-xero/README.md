# PartnerStack → Xero

Keeps Xero's **PartnerStack USD** bank account in step with our PartnerStack balance. The account has no bank feed, so this Zap creates its entries:

- **A reward becomes payable** → Receive Money, `460` Affiliate / Referral Income, no tax, from the program's Xero contact.
- **A withdrawal is sent** → PartnerStack's fee as Spend Money, `404` Bank Fees.

**The withdrawal itself is not booked here.** When the deposit reaches the Wise USD feed, reconcile it in Xero as a **transfer from PartnerStack USD**. The account then returns to zero, plus any rewards not yet withdrawn.

Entries are approved but unreconciled. With no feed there is no statement line to match them to; mark them as reconciled in Xero if you want them off the list.

## Flow

```mermaid
flowchart TD
    T1["⚡ PartnerStack rewards<br/>polled every minute · free<br/>paid, not zero, from 2027-01-01"] --> E
    T2["⚡ PartnerStack payouts<br/>polled every minute · free<br/>sent, from 2027-01-01"] --> E
    E{"empty ping?"} -- yes --> S0["⏹ skip"]
    E -- no --> P{"readable, positive, USD?"}
    P -- no --> X1["❌ throw"]
    P -- yes --> C{"before 2027-01-01?"}
    C -- yes --> S1["⏹ skip"]
    C -- no --> D{"🔎 PartnerStack Entries Recorded<br/>by PartnerStack key · free"}
    D -- found --> S2["⏹ skip"]
    D -- "new reward" --> R{"which program?"}
    R -- Notion --> RM["🌐 Xero Receive Money · 460 · 1 task"]
    R -- "Setup Sessions" --> X2["❌ throw: its income is on an invoice"]
    R -- unknown --> X3["❌ throw: choose how to book it"]
    D -- "new withdrawal" --> B{"🌐 read rewards · 1 task<br/>which batch did it pay?"}
    B -- "none yet" --> W["⏳ 6 hours, up to 5 checks"] --> B
    B -- "still none, or unclear" --> X4["❌ throw: record the fee by hand"]
    B -- found --> F["🌐 Xero Spend Money · 404 · 1 task<br/>(skipped when the fee is zero)"]
    RM --> L["📝 record row · free"]
    F --> L
```

One `workflow.ts`, two deployments. The poll filters in `zap.json` tag each item with `kind` (`reward` or `payout`), which picks the path.

## How the fee is worked out

PartnerStack reports the amount sent, not the fee, and doesn't link a withdrawal to its rewards. But the rewards in one withdrawal share a `payout_id`, so the fee is that batch's total minus the amount sent. A batch fits when the difference is 0 to 5.00 USD, its rewards were paid before the money left, and no earlier withdrawal used it.

If two batches fit with the same fee, the older one is used. If they give different fees, the run throws. This found the right batch for every withdrawal made in 2026.

## When a run fails

| Alert | What to do |
| --- | --- |
| Setup Sessions reward | Its income is already on a Notion Labs invoice. Record a payment on that invoice from PartnerStack USD. (These moved to Lumanu, so none are expected.) |
| Program has no Xero contact | Add the program to `INCOME_PROGRAMS`, or book the reward by hand. |
| No batch, or several, fit a withdrawal | Record the fee by hand as Spend Money from PartnerStack USD, `404`. Add a row to the Table with the withdrawal's key, `Kind` = `payout` and the batch number, so the batch isn't matched again. |
| Withdrawal has since failed | The money is back in PartnerStack. Check whether the fee was returned too. |

## Guards

- **Cutover.** Everything dated before 2027-01-01 (Singapore) was booked by hand. Both the filters and the code refuse it, so a replayed poll can't book it twice.
- **Duplicates.** The **PartnerStack Entries Recorded** Table (`01MB5XME5TR4QRR03DYCQK269X`) is checked first. The PartnerStack key is also Xero's `Idempotency-Key`, which covers a retried step.
- **Privacy.** The payouts response includes our bank details, and rewards include customer details. The filters drop both before anything reaches Zapier's history. Keep it that way when editing them.

## Not covered

- A reward that is cancelled or changed **after** it was paid. Nothing fires, so correct the entry by hand.
- Rewards in other currencies: the run throws.

## Not yet seen live

PartnerStack's behaviour at these moments is inferred from past records, not observed:

- whether a reward gets its `payout_id` when it is paid or only at withdrawal (the rechecks cover a delay of a day)
- what a failed withdrawal's `status` says. Only `new` and `successful` have been seen, so the words in the filter are a guess.

## Cost

- **1 task per reward**, **2 per withdrawal** (rewards read + fee), plus 1 for each recheck. At about three rewards and one withdrawal, that is about 5 tasks a month.
- Polls and skips: 0.

Each new Xero entry also fires [`xero-bank-transactions-to-zapier-table`](../xero-bank-transactions-to-zapier-table/), which mirrors it into a free Table.

## Maintainer notes

- Zapier treats items that already qualify when a poll is first enabled, or republished with a changed trigger, as seen. Check for a reward or withdrawal around that moment and book it by hand if it was missed.
- The rewards read takes one page of 250, newest first. At the current volume that covers years.
- Tests: `npm test` (Node ≥ 22.18, needs `jq`) runs the filters and the whole workflow against a fake SDK, with invented figures. `npm run build` type-checks.
