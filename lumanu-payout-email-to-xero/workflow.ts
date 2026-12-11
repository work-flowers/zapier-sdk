// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/lumanu-payout-email-to-xero
import { defineDurable } from "@zapier/zapier-durable";
import { createZapierSdk } from "@zapier/zapier-sdk";

const sdk = createZapierSdk();

// --- Bindings --------------------------------------------------------------
// The Gmail credential lives on the TRIGGER (zap.json trigger.authentication_id);
// this code never calls Gmail. Xero (XeroCLIAPI) is the `xero_wf` alias: the work.flowers
// Xero connection, never a Knoxx one.
const XERO_CONNECTION = "xero_wf";
const XERO_TENANT = "62699a8c-3351-40e8-9265-bdca5e037b03";
const XERO_API = "https://api.xero.com/api.xro/2.0";

/** "Lumanu USD": a manual Xero bank account (no feed; Lumanu deprecated its
 *  Xero bank feed in Dec 2026). Every payout lands here. */
const LUMANU_BANK_ACCOUNT_ID = "7aa965ab-3583-4f19-a237-b0a11bb82795";

/** A payout often lands before its invoice is approved in Xero (the
 *  setup-session invoice is raised as a draft after the month ends). The run
 *  then rechecks once a day, up to this many checks, and pays the invoice
 *  once it is approved. Xero's API refuses a prepayment in a foreign-currency
 *  account ("multicurrency prepayments are currently not supported",
 *  2026-12-11), so holding the money as a prepayment is not an option. */
const MAX_INVOICE_CHECKS = 60;
const INVOICE_RECHECK_SECONDS = 86400;

/** "Lumanu Payouts Recorded" Zapier Table: one row per payout, keyed on
 *  Lumanu's invoice number. Reads and writes cost no tasks. */
const PAYOUTS_TABLE = "01M9HR7DFAZKREKR6G1F9YGDQ5";

/** Who pays through Lumanu, by the payer name Lumanu prints, lower-cased.
 *  An unknown payer throws: the money is real and someone has to decide
 *  which contact it belongs to. Add a line here when a new payer appears. */
const PAYERS: Record<string, { contactId: string; contactName: string }> = {
  "notion - setup sessions": {
    contactId: "aff36f3e-ab8b-4277-ae8e-6317c761a331",
    contactName: "Notion Labs, Inc.",
  },
};

/** The payee Lumanu must name. Anything else is not our money. */
const PAYEE = "company flow pte. ltd.";

/** Xero dates are the organisation's local date (Singapore, UTC+8). */
const ORG_UTC_OFFSET_MINUTES = 8 * 60;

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

/** A ping carries no value anywhere: every leaf is "", whitespace, null, {}
 *  or []. Decided by values, never key names (Zapier itself sent
 *  {"name":"","querystring":{}} to every catch hook on 2026-12-08). */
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
    if (typeof v === "number") return String(v);
  }
  return null;
}

function daysFromCivil(y: number, m: number, d: number): number {
  const yy = y - (m <= 2 ? 1 : 0);
  const era = Math.floor(yy / 400);
  const yoe = yy - era * 400;
  const mp = (m + 9) % 12;
  const doy = Math.floor((153 * mp + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function civilFromDays(days: number): string {
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  const y = yoe + era * 400 + (m <= 2 ? 1 : 0);
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

/**
 * The email's date as the Singapore calendar date, with no `Date` (the
 * durable's determinism guard rejects `new Date` in the workflow body).
 * Accepts ISO 8601 (`2026-12-11T05:01:15Z`, `…+08:00`) and RFC 2822
 * (`Thu, 11 Dec 2026 05:01:15 +0000`). A bare date is taken as already local.
 */
export function orgDateFromEmailDate(raw: string | null): string | null {
  if (!raw) return null;
  const s = raw.trim();
  let y: number, mo: number, d: number, h = 0, mi = 0, offset: number | null = null;
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/i);
  const rfc = s.match(/^(?:[A-Za-z]{3},\s*)?(\d{1,2})\s+([A-Za-z]{3})[a-z]*\s+(\d{4})\s+(\d{2}):(\d{2})(?::\d{2})?\s*(Z|GMT|UTC|[+-]\d{4})?/i);
  let zone: string | undefined;
  if (iso) {
    [y, mo, d] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
    if (iso[4] === undefined) return `${iso[1]}-${iso[2]}-${iso[3]}`;
    [h, mi] = [Number(iso[4]), Number(iso[5])];
    zone = iso[6];
  } else if (rfc) {
    const m = MONTHS[rfc[2].toLowerCase()];
    if (!m) return null;
    [y, mo, d, h, mi] = [Number(rfc[3]), m, Number(rfc[1]), Number(rfc[4]), Number(rfc[5])];
    zone = rfc[6];
  } else {
    return null;
  }
  if (!zone || /^(z|gmt|utc)$/i.test(zone)) offset = 0;
  else {
    const z = zone.replace(":", "");
    const sign = z[0] === "-" ? -1 : 1;
    offset = sign * (Number(z.slice(1, 3)) * 60 + Number(z.slice(3, 5)));
  }
  const utcMinutes = daysFromCivil(y, mo, d) * 1440 + h * 60 + mi - offset;
  const localMinutes = utcMinutes + ORG_UTC_OFFSET_MINUTES;
  return civilFromDays(Math.floor(localMinutes / 1440));
}

/** "$1,234.50" -> 1234.5; null for anything else. */
export function parseUsd(s: string | null | undefined): number | null {
  const m = (s ?? "").match(/^\$\s?([\d,]+(?:\.\d{1,2})?)$/);
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ""));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

/** The last day of the period Lumanu prints in the description, e.g.
 *  "(Nov 1 - 30 2026)" -> 2026-11-30, "(Nov 28 - Dec 3 2026)" -> 2026-12-03.
 *  Used only to pick between two open invoices of the same amount. */
export function periodEnd(description: string): string | null {
  const m = description.match(/\(\s*[A-Za-z]{3}\s+\d{1,2}\s*-\s*(?:([A-Za-z]{3})\s+)?(\d{1,2}),?\s+(\d{4})\s*\)/);
  if (!m) return null;
  const startMonth = description.match(/\(\s*([A-Za-z]{3})/)?.[1] ?? "";
  const mo = MONTHS[(m[1] ?? startMonth).toLowerCase()];
  if (!mo) return null;
  return `${m[3]}-${String(mo).padStart(2, "0")}-${m[2].padStart(2, "0")}`;
}

export interface Payout {
  payer: string;
  amount: number;
  description: string;
  lumanuInvoice: string;
  date: string;
  messageId: string | null;
}

/** The value on the line after a label line in Lumanu's plain-text body. */
function valueAfter(lines: string[], label: string): string | null {
  const i = lines.findIndex((l) => l.toLowerCase() === label.toLowerCase());
  if (i < 0) return null;
  for (let j = i + 1; j < lines.length; j++) if (lines[j]) return lines[j];
  return null;
}

/**
 * Lumanu's "<payer> just paid you $X with Lumanu!" email.
 * { skip } for another Lumanu email the Gmail query let through (withdrawals,
 * sign-in notices); { error } for a payout email we can't fully read, which
 * the workflow throws on: Lumanu changed the email, and a payout must never
 * go unrecorded in silence.
 */
export function parsePayoutEmail(raw: unknown): { payout: Payout } | { skip: string } | { error: string } {
  const m = (raw ?? {}) as Record<string, any>;
  const subject = firstString(m.subject) ?? "";
  const from = (firstString(m.from?.email, m.from_email, m.from) ?? "").toLowerCase();
  if (!subject && !from) {
    return { error: `Unrecognised payload: no subject or sender. Keys: ${Object.keys(m).slice(0, 20).join(", ")}` };
  }
  const fromAddress = from.match(/[^\s<>"]+@[^\s<>"]+/)?.[0] ?? from;
  if (!/(^|\.)lumanu\.com$/.test(fromAddress.split("@")[1] ?? "")) {
    return { skip: `not from Lumanu: ${fromAddress}` };
  }
  const subj = subject.match(/^(.+?) just paid you (\$[\d,]+(?:\.\d{2})?) with Lumanu!?$/i);
  if (!subj) return { skip: `not a payout email: "${subject}"` };

  const body = firstString(m.body_plain, m.body_html) ?? "";
  const lines = body
    .replace(/<[^>]+>/g, "\n")
    .split(/\r?\n/)
    .map((l) => l.replace(/\*/g, "").replace(/\s+/g, " ").trim());

  const payer = subj[1].trim();
  const subjectAmount = parseUsd(subj[2]);
  const total = parseUsd(valueAfter(lines, "Total"));
  const status = valueAfter(lines, "Status");
  const payee = valueAfter(lines, "Payment to");
  const lumanuInvoice = valueAfter(lines, "Invoice Number");
  const description = valueAfter(lines, "Description") ?? "";
  const date = orgDateFromEmailDate(firstString(m.date, m.internal_date));

  const problems: string[] = [];
  if (subjectAmount === null) problems.push(`amount "${subj[2]}" unreadable`);
  if (total === null) problems.push("no Total");
  else if (subjectAmount !== null && total !== subjectAmount) {
    problems.push(`subject says ${subjectAmount}, Total says ${total}`);
  }
  if ((status ?? "").toLowerCase() !== "paid") problems.push(`Status is "${status ?? "missing"}", not Paid`);
  if ((payee ?? "").toLowerCase() !== PAYEE) problems.push(`paid to "${payee ?? "missing"}", not ${PAYEE}`);
  if (!lumanuInvoice || !/^[A-Za-z0-9-]+$/.test(lumanuInvoice)) problems.push(`Invoice Number "${lumanuInvoice ?? "missing"}" unusable`);
  if (!date) problems.push(`email date "${firstString(m.date) ?? "missing"}" unreadable`);
  if (problems.length > 0) {
    return { error: `Lumanu payout email "${subject}" could not be read: ${problems.join("; ")}` };
  }
  return {
    payout: {
      payer,
      amount: total as number,
      description,
      lumanuInvoice: lumanuInvoice as string,
      date: date as string,
      messageId: firstString(m.message_id, m.id),
    },
  };
}

/** Xero's "/Date(1793404800000+0000)/" or "2026-10-31T00:00:00" -> YYYY-MM-DD. */
export function xeroDate(v: unknown): string | null {
  const s = firstString(v) ?? "";
  const ms = s.match(/\/Date\((-?\d+)/);
  if (ms) return civilFromDays(Math.floor(Number(ms[1]) / 86400000));
  return s.match(/^(\d{4}-\d{2}-\d{2})/)?.[1] ?? null;
}

/**
 * Which open invoice a payout settles: exact AmountDue in USD. One match is
 * taken; two or more are told apart by the invoice date equal to the payout
 * period's last day (the setup-session invoice is dated the month end).
 * None returns null and the run waits for one; several that the date can't
 * tell apart are `ambiguous`, which no amount of waiting resolves.
 */
export function pickInvoice(
  invoices: any[],
  payout: Payout,
): { invoice: any | null; reason: string; ambiguous?: boolean } {
  const candidates = invoices.filter(
    (inv) =>
      String(inv?.Type) === "ACCREC" &&
      String(inv?.Status) === "AUTHORISED" &&
      String(inv?.CurrencyCode ?? "USD") === "USD" &&
      Math.round(Number(inv?.AmountDue) * 100) === Math.round(payout.amount * 100),
  );
  if (candidates.length === 1) return { invoice: candidates[0], reason: "only open invoice for that amount" };
  if (candidates.length === 0) return { invoice: null, reason: "no approved invoice with that amount due" };
  const end = periodEnd(payout.description);
  const dated = end ? candidates.filter((inv) => xeroDate(inv?.DateString ?? inv?.Date) === end) : [];
  if (dated.length === 1) return { invoice: dated[0], reason: `invoice dated ${end}, the payout period's end` };
  return {
    invoice: null,
    ambiguous: true,
    reason: `${candidates.length} open invoices for that amount (${candidates.map((i) => i?.InvoiceNumber).join(", ")}); none singled out by date`,
  };
}

function xeroBody(res: any): any {
  const first = Array.isArray(res?.data) ? res.data[0] : Array.isArray(res) ? res[0] : (res?.data ?? res);
  const body = first?.response?.body ?? first?.body;
  if (typeof body === "string") {
    try {
      return JSON.parse(body);
    } catch {
      return null;
    }
  }
  return body ?? null;
}

/**
 * Inputs for one `_zap_raw_request` call. The `sdk.runAction` itself is
 * written out inside each `ctx.step`: the publish-time analyzer refuses
 * (`malformed-run-action`) a step whose app, action type and action key are
 * not visible on a runAction call in that step, and does not follow helpers.
 */
export function xeroInputs(
  method: string,
  path: string,
  opts: { query?: Record<string, string>; body?: unknown; idempotencyKey?: string },
): Record<string, unknown> {
  const headers: Record<string, string> = { "Xero-Tenant-Id": XERO_TENANT, Accept: "application/json" };
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  // Xero honours Idempotency-Key on writes: a retried step that already
  // landed gets the first response back instead of a second record.
  if (opts.idempotencyKey) headers["Idempotency-Key"] = opts.idempotencyKey;
  return {
    method,
    url: `${XERO_API}/${path}`,
    fail_on_errors: true,
    headers,
    ...(opts.query ? { querystring: opts.query } : {}),
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  };
}

/**
 * Look for the approved invoice this payout settles, rechecking once a day
 * until it appears. Each check is 1 task; the waits are free. Step ids carry
 * the check number, so they are built here rather than in the workflow body
 * (the publish-time analyzer wants literal ids there and does not follow
 * `ctx` into a helper).
 */
async function waitForInvoice(
  ctx: any,
  contactId: string,
  payout: Payout,
): Promise<{ invoice: any; reason: string; checks: number }> {
  let last = "";
  for (let i = 0; i < MAX_INVOICE_CHECKS; i++) {
    const open = await ctx.step(`find-open-invoices-${i}`, async () => {
      const res = await sdk.runAction({
        appKey: "XeroCLIAPI",
        actionType: "write",
        actionKey: "_zap_raw_request",
        connection: XERO_CONNECTION,
        inputs: xeroInputs("GET", "Invoices", {
          query: { ContactIDs: contactId, Statuses: "AUTHORISED", where: 'Type=="ACCREC"' },
        }),
      });
      const body = xeroBody(res);
      return ((body?.Invoices ?? []) as any[]).map((inv) => ({
        InvoiceID: inv?.InvoiceID,
        InvoiceNumber: inv?.InvoiceNumber,
        Type: inv?.Type,
        Status: inv?.Status,
        CurrencyCode: inv?.CurrencyCode,
        AmountDue: inv?.AmountDue,
        DateString: inv?.DateString ?? inv?.Date,
      }));
    });
    const pick = pickInvoice(open, payout);
    if (pick.invoice) return { invoice: pick.invoice, reason: pick.reason, checks: i + 1 };
    if (pick.ambiguous) {
      throw new Error(
        `Lumanu payout ${payout.lumanuInvoice} ($${payout.amount}): ${pick.reason}. ` +
          `Record the payment on the right invoice by hand in Xero (from Lumanu USD).`,
      );
    }
    last = pick.reason;
    if (i < MAX_INVOICE_CHECKS - 1) {
      console.log(`check ${i + 1}: ${pick.reason}; checking again in a day`);
      await ctx.wait(`wait-for-invoice-${i}`, INVOICE_RECHECK_SECONDS);
    }
  }
  throw new Error(
    `Lumanu payout ${payout.lumanuInvoice} ($${payout.amount} from ${payout.payer}, ${payout.date}): ` +
      `${last} after ${MAX_INVOICE_CHECKS} daily checks. Approve the invoice in Xero, then re-run this payout.`,
  );
}

// --- Workflow ----------------------------------------------------------------
const workflow = defineDurable("lumanu-payout-email-to-xero", async (ctx, rawInput: unknown) => {
  const payload = normalizeInput(rawInput);
  if (isEmptyPing(payload)) {
    console.log("skipping: empty payload (manual test or ping)");
    return { skipped: "empty-payload" };
  }

  // 1. Read the email (free). Non-payout Lumanu mail skips; a payout email we
  //    can't read throws.
  const parsed = parsePayoutEmail(payload);
  if ("error" in parsed) throw new Error(parsed.error);
  if ("skip" in parsed) {
    console.log(`skipping: ${parsed.skip}`);
    return { skipped: parsed.skip };
  }
  const payout = parsed.payout;
  const payer = PAYERS[payout.payer.toLowerCase()];
  if (!payer) {
    throw new Error(
      `Lumanu payout of $${payout.amount} from unknown payer "${payout.payer}" (Lumanu invoice ${payout.lumanuInvoice}). ` +
        `Add it to PAYERS in workflow.ts with its Xero contact, then re-run.`,
    );
  }

  // 2. Already recorded? (free Table read)
  const seen = await ctx.step("find-recorded-payout", async () =>
    sdk.listTableRecords({
      table: PAYOUTS_TABLE,
      keyMode: "names",
      filters: [{ fieldKey: "Lumanu Invoice Number", operator: "exact", value: payout.lumanuInvoice }],
      pageSize: 1,
    }),
  );
  const prior = (seen as any)?.data?.[0];
  if (prior) {
    console.log(`Lumanu invoice ${payout.lumanuInvoice} already recorded: ${prior?.data?.["Xero Record"] ?? "?"}`);
    return { skipped: "already-recorded", lumanuInvoice: payout.lumanuInvoice, xeroRecord: prior?.data?.["Xero Record"] ?? null };
  }

  // 3. The approved invoice to this contact for exactly this amount: 1 task
  //    per check, rechecked daily until it is approved.
  const found = await waitForInvoice(ctx, payer.contactId, payout);
  const invoice = found.invoice;
  const reference = `Lumanu ${payout.lumanuInvoice}`;

  // 4. Pay it from Lumanu USD (1 task).
  const paid = await ctx.step("pay-invoice", async () => {
    const res = await sdk.runAction({
      appKey: "XeroCLIAPI",
      actionType: "write",
      actionKey: "_zap_raw_request",
      connection: XERO_CONNECTION,
      inputs: xeroInputs("PUT", "Payments", {
        idempotencyKey: `lumanu-${payout.lumanuInvoice}-payment`,
        body: {
          Invoice: { InvoiceID: invoice.InvoiceID },
          Account: { AccountID: LUMANU_BANK_ACCOUNT_ID },
          Date: payout.date,
          Amount: payout.amount,
          Reference: reference,
          // Left for Dennis to reconcile in Xero (also the API default).
          IsReconciled: false,
        },
      }),
    });
    const body = xeroBody(res);
    const p = body?.Payments?.[0];
    if (!p?.PaymentID) throw new Error(`Xero returned no PaymentID: ${JSON.stringify(body).slice(0, 500)}`);
    return { paymentId: p.PaymentID as string };
  });
  const outcome = "invoice-paid";
  const xeroRecord = `${invoice.InvoiceNumber} payment ${paid.paymentId}`;

  // 5. Record it (free). Written only after Xero accepted the write, so a run
  //    that failed halfway does not block its own re-run. A Table error is
  //    logged, not thrown: the money is already in Xero.
  await ctx.step("record-payout-row", async () => {
    try {
      await sdk.createTableRecords({
        table: PAYOUTS_TABLE,
        keyMode: "names",
        records: [
          {
            data: {
              "Lumanu Invoice Number": payout.lumanuInvoice,
              Payer: payout.payer,
              "Amount USD": payout.amount,
              "Payment Date": payout.date,
              Description: payout.description,
              "Gmail Message ID": payout.messageId ?? "",
              "Xero Record": xeroRecord,
              Outcome: outcome,
            },
          },
        ],
      });
      return { recorded: true };
    } catch (e) {
      console.log(`WARNING: Table write failed (${(e as Error).message}); Xero record ${xeroRecord} stands`);
      return { recorded: false };
    }
  });

  return {
    outcome,
    lumanuInvoice: payout.lumanuInvoice,
    payer: payout.payer,
    contact: payer.contactName,
    amountUsd: payout.amount,
    date: payout.date,
    xeroRecord,
    match: found.reason,
    invoiceChecks: found.checks,
  };
});

export default workflow;
