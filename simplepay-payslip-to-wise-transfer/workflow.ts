// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/simplepay-payslip-to-wise-transfer
//
// A payslip lands in a SimplePay pay run -> an UNFUNDED Wise transfer of its net
// pay to that employee's existing Wise recipient. One run per payslip, so a pay
// run with several employees fans out by itself and one bad row can't block the
// others. A person funds the transfer in Wise; nothing here moves money, and
// recipients are never created or edited.
//
// PRIVACY: this repo is public and Zapier's error alerts are read by more people than
// payroll should be. Never put an amount in a log line, an error or the output.
import { defineDurable } from "@zapier/zapier-durable";
import { createZapierSdk } from "@zapier/zapier-sdk";

const sdk = createZapierSdk();

// --- Bindings --------------------------------------------------------------
/** API by Zapier connection "Wise - workFlowers". The SimplePay credential
 *  lives on the TRIGGER; this code never calls SimplePay. */
const WISE_CONNECTION = "wise_wf";
const WISE_API = "https://api.wise.com";
/** Our Wise business profile. */
const WISE_PROFILE_ID = 80913588;

/** SimplePay Singapore pays in SGD; payslips carry no currency field. */
const CURRENCY = "SGD";

/** "Wise Recipient Map", shared with xero-bill-approved-to-wise-transfer. A row
 *  with a SimplePay Employee ID is also that employee's salary recipient. */
const RECIPIENT_MAP_TABLE = "01M9KK2SXHW7TT2WR8QGG6QVQD";
/** "Wise Transfers from Bills", shared likewise. Payslip rows are keyed
 *  "simplepay:<payslip id>" and leave Amount blank. */
const TRANSFERS_TABLE = "01M9KK2VJ9G65K9XFQYN2RWK2F";

/** Payslips dated before this were paid by hand before the Zap existed. It
 *  covers the first poll after enabling, and an old pay run being recreated. */
const FIRST_PAYSLIP_DATE = "2026-12-01";

/** SimplePay payment methods that are not a bank transfer. */
const NOT_BY_TRANSFER = ["cash", "cheque"];

// --- Pure helpers ----------------------------------------------------------
export function normalizeInput(rawInput: unknown): unknown {
  let v: unknown = rawInput;
  for (let i = 0; i < 4 && typeof v === "string"; i++) {
    const t = v.trim();
    if (t[0] !== "{" && t[0] !== "[" && t[0] !== '"') break;
    try {
      v = JSON.parse(t);
    } catch {
      break;
    }
  }
  return v;
}

/** A ping carries no value anywhere: every leaf is "", whitespace, null, {} or []. */
export function isEmptyPing(raw: unknown): boolean {
  const v = normalizeInput(raw);
  if (v === null || v === undefined) return true;
  if (typeof v === "string") return v.trim() === "";
  if (Array.isArray(v)) return v.every(isEmptyPing);
  if (typeof v === "object") return Object.values(v as object).every(isEmptyPing);
  return false;
}

function firstString(...vals: unknown[]): string | null {
  for (const v of vals) {
    if (typeof v === "string" && v.trim() !== "") return v.trim();
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return null;
}

/** "1,234.50" / 1234.5 -> 1234.5; null when absent or unreadable (never 0). */
export function parseAmount(v: unknown): number | null {
  const s = firstString(v);
  if (s === null) return null;
  const n = Number(s.replace(/,/g, ""));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

export interface Payslip {
  payslipId: string;
  payRunId: string;
  date: string;
  special: boolean;
  netPay: number;
  employeeId: string;
  employeeName: string;
  paymentMethod: string;
}

/** The item the trigger's response filter builds (see zap.json). Anything
 *  unreadable is an error, never a guess; the value itself is never echoed. */
export function parsePayslip(raw: unknown): { payslip: Payslip } | { error: string } {
  const p = (raw ?? {}) as Record<string, unknown>;
  const payslipId = firstString(p.payslip_id);
  const payRunId = firstString(p.payment_run_id);
  const employeeId = firstString(p.employee_id);
  const date = firstString(p.date) ?? "";
  const netPay = parseAmount(p.nett_pay);
  const problems: string[] = [];
  // Up to 12 digits each: they are packed into a UUID below.
  if (!payslipId || !/^\d{1,12}$/.test(payslipId)) problems.push("payslip_id");
  if (!payRunId || !/^\d{1,12}$/.test(payRunId)) problems.push("payment_run_id");
  if (!employeeId || !/^\d+$/.test(employeeId)) problems.push("employee_id");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) problems.push("date");
  if (netPay === null) problems.push("nett_pay");
  if (problems.length > 0) {
    return { error: `Payslip ${payslipId ?? "?"}: missing or unreadable ${problems.join(", ")}. No transfer created.` };
  }
  return {
    payslip: {
      payslipId: payslipId as string,
      payRunId: payRunId as string,
      date,
      special: p.special === true,
      netPay: netPay as number,
      employeeId: employeeId as string,
      employeeName: firstString(p.employee_name) ?? `employee ${employeeId}`,
      paymentMethod: (firstString(p.payment_method) ?? "").toLowerCase(),
    },
  };
}

/** Same wording as the salary transfers made by hand; both fit the 18
 *  characters every rail accepts. */
export function transferReference(p: Pick<Payslip, "special" | "date">): string {
  return `${p.special ? "Payroll" : "Salary"} ${p.date}`;
}

/** Wise's idempotency key must be a UUID. Packing both ids into one makes a
 *  re-delivered payslip the same key, and a recreated pay run a new one. */
export function customerTransactionId(p: Pick<Payslip, "payslipId" | "payRunId">): string {
  const a = p.payslipId.padStart(12, "0");
  return `${a.slice(0, 8)}-${a.slice(8)}-4000-8000-${p.payRunId.padStart(12, "0")}`;
}

export const ledgerKey = (payslipId: string): string => `simplepay:${payslipId}`;
export const ledgerRun = (payRunId: string): string => `SimplePay pay run ${payRunId}`;

export interface MapRow {
  employeeId: string;
  currency: string;
  recipientId: string | null;
  payoutCurrency: string | null;
}

/** Exactly one row must name this employee. Unlike a bill, a payslip with no
 *  row is an error: someone would otherwise silently not be paid. */
export function pickRecipient(rows: MapRow[], employeeId: string): { recipientId: string } | { error: string } {
  const matches = rows.filter((r) => r.employeeId === employeeId);
  if (matches.length === 0) return { error: `no Wise Recipient Map row has SimplePay Employee ID ${employeeId}` };
  if (matches.length > 1) return { error: `${matches.length} Wise Recipient Map rows have SimplePay Employee ID ${employeeId}; keep one` };
  const row = matches[0];
  const id = (row.recipientId ?? "").trim();
  if (!/^\d+$/.test(id)) return { error: `the Wise Recipient Map row for SimplePay Employee ID ${employeeId} has no usable Wise Recipient ID` };
  const currency = row.currency.toUpperCase();
  const payout = (row.payoutCurrency ?? "").trim().toUpperCase() || currency;
  if (currency !== CURRENCY || payout !== CURRENCY) {
    return { error: `the Wise Recipient Map row for SimplePay Employee ID ${employeeId} must be a ${CURRENCY} row with no other Pay Out Currency` };
  }
  return { recipientId: id };
}

/** The checks on the live Wise recipient. */
export function checkRecipient(r: any): string | null {
  if (!r || typeof r !== "object") return "Wise returned no recipient";
  if (r.active === false) return "the Wise recipient is no longer active";
  if (r.ownedByCustomer === true) return "the Wise recipient is one of our own accounts";
  if (String(r.currency ?? "").toUpperCase() !== CURRENCY) return `the Wise recipient does not receive ${CURRENCY}`;
  if (Number(r.profileId) !== WISE_PROFILE_ID) return "the Wise recipient belongs to another Wise profile";
  return null;
}

/** The quote must deliver exactly the net pay, SGD to SGD, to the mapped
 *  recipient. One we could not read must be a Wise account (payOut BALANCE). */
export function checkQuote(q: any, netPay: number, recipientId: string, recipientRead: boolean): string | null {
  if (q.sourceCurrency !== CURRENCY || q.targetCurrency !== CURRENCY) return `Wise did not quote ${CURRENCY} to ${CURRENCY}`;
  if (parseAmount(q.targetAmount) !== netPay) return "Wise quoted a different amount from the payslip's net pay";
  if (q.targetAccount !== undefined && q.targetAccount !== null && String(q.targetAccount) !== recipientId) {
    return `Wise quoted to recipient ${q.targetAccount}, not ${recipientId}`;
  }
  if (!recipientRead && q.payOut !== "BALANCE") return `recipient ${recipientId} can't be read and isn't a Wise account`;
  return null;
}

/** An earlier transfer for a payslip whose pay run was recreated.
 *  "gone": it was cancelled or refunded, so a new one is right. */
export function comparePrior(t: any, netPay: number): "same" | "changed" | "gone" {
  if (["cancelled", "funds_refunded"].includes(String(t.status))) return "gone";
  return t.targetCurrency === CURRENCY && parseAmount(t.targetValue) === netPay ? "same" : "changed";
}

/** Wise's own reason with decimal amounts masked: error alerts are widely read. */
export function wiseReason(status: number, text: string): string {
  let msg = "";
  try {
    const b = JSON.parse(text);
    const errs: any[] = Array.isArray(b?.errors) ? b.errors : [b];
    msg = errs
      .slice(0, 5)
      .map((e) => [firstString(e?.code), firstString(e?.path), firstString(e?.message, e?.error)].filter(Boolean).join(" "))
      .filter(Boolean)
      .join("; ");
  } catch {
    // Not JSON (a gateway page): the status says enough.
  }
  return `${status}${msg ? ` ${msg.replace(/\d[\d,]*(\.\d+)?/g, "#").slice(0, 400)}` : ""}`;
}

function tableRows(res: any): Record<string, any>[] {
  return ((res?.data ?? []) as any[]).map((r) => (r?.data ?? {}) as Record<string, any>);
}

type WiseResult = { ok: true; body: any } | { ok: false; status: number; reason: string };

/** A 429 or 5xx throws, so the step retries it. Any other refusal is returned:
 *  retrying can't fix it, and exhausted retries would hide Wise's reason. */
async function readWise(res: Response): Promise<WiseResult> {
  const text = await res.text();
  if (res.ok) return { ok: true, body: JSON.parse(text) };
  const reason = wiseReason(res.status, text);
  if (res.status === 429 || res.status >= 500) throw new Error(`Wise answered ${reason}`);
  return { ok: false, status: res.status, reason };
}

// --- Workflow ----------------------------------------------------------------
const workflow = defineDurable("simplepay-payslip-to-wise-transfer", async (ctx, rawInput: unknown) => {
  const payload = normalizeInput(rawInput);
  if (isEmptyPing(payload)) {
    console.log("skipping: empty payload (manual test or ping)");
    return { skipped: "empty-payload" };
  }

  // 1. Read the payslip off the trigger, and drop what we don't pay (free).
  const parsed = parsePayslip(payload);
  if ("error" in parsed) throw new Error(parsed.error);
  const slip = parsed.payslip;
  const label = `Payslip ${slip.payslipId} (${slip.employeeName}, ${slip.date})`;
  const ids = { payslipId: slip.payslipId, payRunId: slip.payRunId };
  if (slip.date < FIRST_PAYSLIP_DATE) {
    console.log(`skipping ${label}: dated before ${FIRST_PAYSLIP_DATE}`);
    return { skipped: "before-go-live", ...ids };
  }
  if (NOT_BY_TRANSFER.includes(slip.paymentMethod)) {
    console.log(`skipping ${label}: SimplePay payment method is ${slip.paymentMethod}`);
    return { skipped: "not-paid-by-transfer", ...ids };
  }
  if (slip.netPay <= 0) {
    console.log(`skipping ${label}: nothing to pay`);
    return { skipped: "nothing-to-pay", ...ids };
  }

  // 2. Already prepared? (free, plus 1 task per earlier transfer to compare)
  const seen = await ctx.step("find-prior-transfer", async () =>
    sdk.listTableRecords({
      table: TRANSFERS_TABLE,
      keyMode: "names",
      filters: [{ fieldKey: "Xero Invoice ID", operator: "exact", value: ledgerKey(slip.payslipId) }],
      pageSize: 20,
    }),
  );
  const priors = tableRows(seen)
    .map((r) => ({ run: firstString(r["Bill Number"]), transferId: firstString(r["Wise Transfer ID"]) }))
    .filter((r) => r.transferId !== null);
  if (priors.some((r) => r.run === ledgerRun(slip.payRunId))) {
    console.log(`skipping ${label}: already prepared for pay run ${slip.payRunId}`);
    return { skipped: "already-prepared", ...ids };
  }
  if (priors.length > 0) {
    // The pay run was deleted and recreated. Never add a second live transfer.
    const earlier = await ctx.step("read-earlier-transfers", async () => {
      const out: { id: string; state: "same" | "changed" | "gone" | "unreadable" }[] = [];
      for (const prior of priors) {
        const id = prior.transferId as string;
        const r = await readWise(await sdk.fetch(`${WISE_API}/v1/transfers/${id}`, { connection: WISE_CONNECTION, method: "GET" }));
        out.push({ id, state: r.ok ? comparePrior(r.body, slip.netPay) : "unreadable" });
      }
      return out;
    });
    const blocking = earlier.find((e) => e.state === "changed" || e.state === "unreadable");
    if (blocking) {
      throw new Error(
        `${label}: its pay run was recreated, and earlier Wise transfer ${blocking.id} ` +
          `${blocking.state === "changed" ? "has a different amount" : "could not be read"}. No second transfer created. ` +
          `If that one is unpaid, cancel it in Wise and re-run; if it was paid, settle the difference by hand.`,
      );
    }
    const same = earlier.find((e) => e.state === "same");
    if (same) {
      console.log(`skipping ${label}: pay run recreated, but Wise transfer ${same.id} already covers it`);
      return { skipped: "already-prepared", ...ids, wiseTransferId: same.id };
    }
  }

  // 3. Which recipient? (free)
  const mapRes = await ctx.step("find-recipient-map-rows", async () =>
    sdk.listTableRecords({
      table: RECIPIENT_MAP_TABLE,
      keyMode: "names",
      filters: [{ fieldKey: "SimplePay Employee ID", operator: "exact", value: slip.employeeId }],
      pageSize: 20,
    }),
  );
  const pick = pickRecipient(
    tableRows(mapRes).map((r) => ({
      employeeId: firstString(r["SimplePay Employee ID"]) ?? "",
      currency: firstString(r["Currency"]) ?? "",
      recipientId: firstString(r["Wise Recipient ID"]),
      payoutCurrency: firstString(r["Pay Out Currency"]),
    })),
    slip.employeeId,
  );
  if ("error" in pick) throw new Error(`${label}: ${pick.error}. No transfer created. Fix the Table, then re-run.`);

  // 4. Check the recipient live (1 task). A Wise-to-Wise recipient answers
  //    401/403/404 here; the quote's payOut proves what it is instead.
  const recipient = await ctx.step("read-wise-recipient", async () => {
    const r = await readWise(
      await sdk.fetch(`${WISE_API}/v2/accounts/${pick.recipientId}`, { connection: WISE_CONNECTION, method: "GET" }),
    );
    if (!r.ok) return { readable: false as const, status: r.status, reason: r.reason };
    const a = r.body;
    return {
      readable: true as const,
      profileId: a?.profileId ?? a?.profile,
      currency: a?.currency,
      active: a?.active,
      ownedByCustomer: a?.ownedByCustomer,
    };
  });
  const badRecipient = recipient.readable
    ? checkRecipient(recipient)
    : [401, 403, 404].includes(recipient.status)
      ? null
      : `Wise refused to read the recipient: ${recipient.reason}`;
  if (badRecipient) throw new Error(`${label}: ${badRecipient} (recipient ${pick.recipientId}). No transfer created.`);

  // 5. Quote (1 task). payIn sets balance pricing; preferredPayIn makes the
  //    balance the funding screen's first choice.
  const quoted = await ctx.step("create-quote", async () => {
    const r = await readWise(
      await sdk.fetch(`${WISE_API}/v3/profiles/${WISE_PROFILE_ID}/quotes`, {
        connection: WISE_CONNECTION,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceCurrency: CURRENCY,
          targetCurrency: CURRENCY,
          targetAmount: slip.netPay,
          targetAccount: Number(pick.recipientId),
          payIn: "BALANCE",
          preferredPayIn: "BALANCE",
        }),
      }),
    );
    if (!r.ok) return { ok: false as const, reason: r.reason };
    return {
      ok: true as const,
      id: firstString(r.body?.id),
      problem: checkQuote(r.body ?? {}, slip.netPay, pick.recipientId, recipient.readable),
    };
  });
  if (!quoted.ok) throw new Error(`${label}: Wise refused the quote: ${quoted.reason}. No transfer created.`);
  if (quoted.problem || !quoted.id) {
    throw new Error(`${label}: ${quoted.problem ?? "Wise's quote has no id"}. No transfer created.`);
  }

  // 6. The transfer, UNFUNDED (1 task). Replaying it returns the same transfer.
  const reference = transferReference(slip);
  const created = await ctx.step("create-transfer", async () => {
    const r = await readWise(
      await sdk.fetch(`${WISE_API}/v1/transfers`, {
        connection: WISE_CONNECTION,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          targetAccount: Number(pick.recipientId),
          quoteUuid: quoted.id,
          customerTransactionId: customerTransactionId(slip),
          details: { reference },
        }),
      }),
    );
    return r.ok
      ? { ok: true as const, id: firstString(r.body?.id), status: firstString(r.body?.status) }
      : { ok: false as const, reason: r.reason };
  });
  if (!created.ok) throw new Error(`${label}: Wise refused the transfer: ${created.reason}.`);
  if (!created.id) throw new Error(`${label}: Wise's answer has no transfer id. Check Wise before re-running.`);

  // 7. Record it, without the amount (free). Logged, not thrown: the transfer
  //    exists, and customerTransactionId still blocks a duplicate.
  await ctx.step("record-transfer-row", async () => {
    try {
      await sdk.createTableRecords({
        table: TRANSFERS_TABLE,
        keyMode: "names",
        records: [
          {
            data: {
              "Xero Invoice ID": ledgerKey(slip.payslipId),
              "Bill Number": ledgerRun(slip.payRunId),
              "Xero Contact Name": slip.employeeName,
              Currency: CURRENCY,
              "Wise Transfer ID": created.id,
              "Wise Recipient ID": pick.recipientId,
              Outcome: `prepared (${created.status ?? "unfunded"}), ${reference}`,
            },
          },
        ],
      });
      return { recorded: true };
    } catch (e) {
      console.log(`WARNING: Table write failed (${(e as Error).message}); Wise transfer ${created.id} stands`);
      return { recorded: false };
    }
  });

  console.log(`prepared Wise transfer ${created.id} for ${label}, reference "${reference}". Fund it in Wise.`);
  return { outcome: "transfer-prepared", ...ids, wiseTransferId: created.id, wiseStatus: created.status, reference };
});

export default workflow;
