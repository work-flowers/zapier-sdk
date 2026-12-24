# SimplePay payslip → Wise transfer

When a payslip is added to a pay run in SimplePay, this Zap prepares the matching **Wise transfer**:
the payslip's net pay, in SGD, to that employee's **existing** Wise recipient. It does **not** fund it.
The transfer waits in Wise until someone pays it.

**One run per payslip.** The trigger emits one item per payslip, so a pay run with five employees
starts five runs, and a problem with one employee can't hold up the others.

**The signal is the pay run, not finalising.** SimplePay finalises payslips one at a time, and a pay run
is created from them afterwards. Finalised payslips that aren't in a pay run do nothing here.

## Flow

```mermaid
flowchart TD
    T["⚡ SimplePay employees + recent payslips<br/>polled every minute · free<br/>one item per finalised payslip in a pay run"] --> E{"empty ping?"}
    E -- yes --> S0["⏹ skip"]
    E -- no --> P{"ids, date and net pay readable?"}
    P -- no --> X1["❌ throw"]
    P -- yes --> G{"before go-live · cash/cheque ·<br/>nothing to pay?"}
    G -- yes --> S1["⏹ skip"]
    G -- no --> D{"🔎 Wise Transfers from Bills<br/>by payslip id · free"}
    D -- "same pay run" --> S2["⏹ skip"]
    D -- "earlier pay run" --> W0["🌐 read that Wise transfer · 1 task"]
    W0 -- "same amount" --> S2
    W0 -- "different or unreadable" --> X2["❌ throw — no second transfer"]
    W0 -- "cancelled" --> M
    D -- new --> M{"🔎 Wise Recipient Map<br/>by SimplePay Employee ID · free"}
    M -- "no row, two rows, not SGD" --> X3["❌ throw — fix the map"]
    M -- one --> R["🌐 read recipient · 1 task<br/>active · SGD · our profile · not ours"]
    R -- bad --> X4["❌ throw"]
    R -- ok --> Q["🌐 quote · 1 task<br/>must deliver exactly the net pay"]
    Q -- mismatch --> X4
    Q -- ok --> F["🌐 transfer · UNFUNDED · 1 task<br/>reference = Salary + payslip date"]
    F --> L["📝 record row, no amount · free"]
    L --> H["✅ a person funds it in Wise"]
```

## Adding an employee

The map is the [`Wise Recipient Map`](../xero-bill-approved-to-wise-transfer/#the-wise-recipient-map)
Zapier Table (`01M9KK2SXHW7TT2WR8QGG6QVQD`), matched on its **SimplePay Employee ID** column. Names are
never matched.

1. Create the employee's SGD recipient in Wise.
   [`wise-new-recipient-to-recipient-map`](../wise-new-recipient-to-recipient-map/) adds its row within
   a couple of minutes. Wise-to-Wise recipients aren't listed by Wise, so add those rows by hand.
2. Put the employee's SimplePay ID (the number in their SimplePay URL, or from
   `GET /clients/302508/employees`) in that row.

The row must say `SGD`, and only one row may carry a given employee ID. The Xero contact may be blank:
the bill Zap matches on it and ignores the row otherwise. If the employee is also paid expense claims,
one row can serve both.

An employee **without** a row makes the run fail with an alert naming their SimplePay ID. That differs
from the bill Zap, where an unmapped contact is a normal skip, because here someone would go unpaid.
Fix the row and re-run it from Zapier's history.

## Guards

- **Duplicates.** `Wise Transfers from Bills` (`01M9KK2VJ9G65K9XFQYN2RWK2F`) is checked first, keyed
  `simplepay:<payslip id>`. Behind it, the payslip and pay run ids form Wise's `customerTransactionId`, so
  a re-delivered payslip can't create a second transfer.
- **Corrections.** Changing a paid payslip in SimplePay means deleting the pay run and making a new one,
  which fires again. If the earlier Wise transfer still has the right amount, the run skips. If the amount
  changed, it throws: cancel the old transfer in Wise and re-run, or settle the difference by hand. If the
  old transfer was already cancelled, a new one is prepared.
- **Go-live date.** Payslips dated before `FIRST_PAYSLIP_DATE` (2026-12-01) are skipped. They were paid by
  hand.
- **Payment method.** `cash` and `cheque` employees are skipped. Anything else is paid by transfer.
- **Recipient and quote.** Same live checks as the bill Zap.

## Privacy

- **The Zap is private on Zapier**, an exception to repo rule 7: the run input holds the net pay, and an
  account-visible Zap shows its history to everyone on the account.
- The trigger's response filter drops identity numbers, bank details, birth dates and addresses before
  anything reaches Zapier's history.
- No amount goes into log lines, errors, the run output or a Table. Error alerts are read more widely than
  payroll should be, so figures in Wise's messages are masked too. The tests assert this on every case.

## Cost

- **3 tasks per employee per pay run** (recipient read, quote, transfer). One employee paid monthly is
  about 3 tasks a month.
- Polls and skips: 0. A recreated pay run costs 1 task per earlier transfer it compares.

## Maintainer notes

- **Go-live order matters.** Zapier treats payslips that already qualify when the Zap is first enabled as
  seen. A pay run created before that is never picked up, so pay it by hand.
- The same applies after a trigger change: a republished trigger starts fresh.
- An unfunded Wise transfer expires if it isn't paid within about two weeks.
- SimplePay's API documentation lists no webhooks, hence the poll. It runs at the default of about once a
  minute, 60 calls an hour against SimplePay's limit of 1,000. `GET /payment_runs/:id/payslips` has no
  employee id, so the employees endpoint is used instead.
- Tests: `npm test` (Node ≥ 23, or 22 with type stripping) runs the whole workflow against a fake SDK.
