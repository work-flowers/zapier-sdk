// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/xero-bill-approved-to-wise-transfer
//
// Xero bill approved (AUTHORISED) -> an UNFUNDED Wise transfer to the vendor's
// existing Wise recipient, in the bill's own currency, for the amount due, with
// the bill number as the reference. A map row may instead say "pay out in"
// another currency (a USD bill to an SGD-only account): then the bill's exact
// amount is sent from that currency's balance and Wise converts it. Dennis funds it in Wise; nothing here moves
// money. Recipients are never created or edited here: which recipient pays which
// contact is a row Dennis keeps in the "Wise Recipient Map" Zapier Table.
import { defineDurable } from "@zapier/zapier-durable";
import { createZapierSdk } from "@zapier/zapier-sdk";

const sdk = createZapierSdk();

// --- Bindings --------------------------------------------------------------
/** API by Zapier connection "Wise - workFlowers" (the Wise personal token).
 *  The Xero credential lives on the TRIGGER; this code never calls Xero. */
const WISE_CONNECTION = "wise_wf";
const WISE_API = "https://api.wise.com";
/** Company Flow Pte. Ltd. business profile (GET /v2/profiles, 2026-07-30). */
const WISE_PROFILE_ID = 80913588;

/** Currencies we hold a Wise balance in. A bill in one of these is quoted
 *  from the same-currency balance (no conversion); any other currency is
 *  converted from SGD. Dennis picks the actual funding source when he pays. */
const BALANCE_CURRENCIES = ["SGD", "USD"];

/** "Wise Recipient Map": Xero Contact ID + Currency -> Wise Recipient ID, with an
 *  optional "Pay Out Currency" when the recipient receives another currency.
 *  Maintained by hand. Reads are free. */
const RECIPIENT_MAP_TABLE = "01M9KK2SXHW7TT2WR8QGG6QVQD";
/** "Wise Transfers from Bills": one row per bill handled. Reads and writes are free. */
const TRANSFERS_TABLE = "01M9KK2VJ9G65K9XFQYN2RWK2F";

/** A polled bill last updated more than this many days ago is not news: it
 *  guards the first poll after enabling from preparing transfers for bills
 *  approved long ago (and very likely paid by hand already). */
const STALE_DAYS = 7;

/** Wise rejects long references on some routes; 18 characters is safe for
 *  every rail we use (SGD local/PayNow, US ACH and FedWire). */
const REFERENCE_MAX = 18;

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

export function daysFromCivil(y: number, m: number, d: number): number {
  const yy = y - (m <= 2 ? 1 : 0);
  const era = Math.floor(yy / 400);
  const yoe = yy - era * 400;
  const mp = (m + 9) % 12;
  const doy = Math.floor((153 * mp + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

/** Xero's "/Date(1793404800000+0000)/" or "2026-12-11T05:01:15" -> day number. */
export function xeroDayNumber(v: unknown): number | null {
  const s = firstString(v);
  if (!s) return null;
  const ms = /\/Date\((-?\d+)/.exec(s);
  if (ms) return Math.floor(Number(ms[1]) / 86400000);
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (iso) return daysFromCivil(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  return null;
}

export interface Bill {
  invoiceId: string;
  number: string | null;
  contactId: string;
  contactName: string;
  currency: string;
  amountDue: number;
  amountPaid: number;
  updatedDay: number | null;
}

/**
 * The bill the Xero `bill` trigger hands over (Xero's own invoice shape).
 * { skip } for something that is not an approved, unpaid bill; { error } for a
 * bill whose money fields we can't read, which must never be guessed at.
 */
export function parseBill(raw: unknown): { bill: Bill } | { skip: string } | { error: string } {
  const p = (raw ?? {}) as Record<string, any>;
  const invoiceId = firstString(p.InvoiceID);
  if (!invoiceId) {
    return { error: `Unrecognised payload: no InvoiceID. Keys: ${Object.keys(p).slice(0, 20).join(", ")}` };
  }
  const type = firstString(p.Type);
  const status = firstString(p.Status);
  if (type !== "ACCPAY") return { skip: `not a bill (Type ${type ?? "missing"})` };
  if (status !== "AUTHORISED") return { skip: `not awaiting payment (Status ${status ?? "missing"})` };

  const contactId = firstString(p.Contact?.ContactID, p.ContactID);
  const contactName = firstString(p.Contact?.Name, p.ContactName) ?? "";
  const currency = (firstString(p.CurrencyCode) ?? "").toUpperCase();
  const amountDue = parseAmount(p.AmountDue);
  const amountPaid = parseAmount(p.AmountPaid) ?? 0;
  const problems: string[] = [];
  if (!contactId) problems.push("no Contact.ContactID");
  if (!/^[A-Z]{3}$/.test(currency)) problems.push(`CurrencyCode "${currency || "missing"}" unusable`);
  if (amountDue === null) problems.push(`AmountDue "${firstString(p.AmountDue) ?? "missing"}" unreadable`);
  if (problems.length > 0) {
    return { error: `Bill ${firstString(p.InvoiceNumber) ?? invoiceId}: ${problems.join("; ")}` };
  }
  return {
    bill: {
      invoiceId,
      number: firstString(p.InvoiceNumber, p.Reference),
      contactId: contactId as string,
      contactName,
      currency,
      amountDue: amountDue as number,
      amountPaid,
      updatedDay: xeroDayNumber(p.UpdatedDateUTC),
    },
  };
}

/** The transfer reference: the bill number, else "Bill <first 8 of the id>",
 *  kept to characters and a length every rail accepts. */
export function transferReference(bill: Pick<Bill, "number" | "invoiceId">): string {
  const base = bill.number ?? `Bill ${bill.invoiceId.slice(0, 8)}`;
  const clean = base.replace(/[^A-Za-z0-9 \-./]/g, "").replace(/\s+/g, " ").trim();
  return (clean || `Bill ${bill.invoiceId.slice(0, 8)}`).slice(0, REFERENCE_MAX).trim();
}

export interface MapRow {
  contactId: string;
  currency: string;
  recipientId: string | null;
  recipientName: string | null;
  /** Blank = the bill's own currency. */
  payoutCurrency: string | null;
}

export interface RecipientPick {
  recipientId: string;
  recipientName: string | null;
  /** What the recipient receives. Differs from the bill's currency only when a
   *  map row says so explicitly; then the bill's amount is sent and converted. */
  payoutCurrency: string;
}

/**
 * Which recipient pays this bill. No row means the contact is not paid by
 * Wise transfer (card subscriptions, payroll...), which is the normal case and
 * a free skip. A row with a blank recipient is waiting for Dennis to pick one.
 * Two rows for the same contact and currency is a broken map, never a guess.
 */
export function pickRecipient(
  rows: MapRow[],
  bill: Pick<Bill, "contactId" | "currency">,
): RecipientPick | { skip: string } | { error: string } {
  const matches = rows.filter(
    (r) => r.contactId.toLowerCase() === bill.contactId.toLowerCase() && r.currency.toUpperCase() === bill.currency,
  );
  if (matches.length === 0) return { skip: `no Wise Recipient Map row for this contact in ${bill.currency}` };
  if (matches.length > 1) {
    return { error: `${matches.length} Wise Recipient Map rows for contact ${bill.contactId} in ${bill.currency}; keep one` };
  }
  const id = (matches[0].recipientId ?? "").trim();
  if (!id) return { skip: `Wise Recipient Map row for ${bill.currency} has no recipient picked yet` };
  if (!/^\d+$/.test(id)) return { error: `Wise Recipient Map recipient id "${id}" is not a Wise recipient id` };
  const payout = (matches[0].payoutCurrency ?? "").trim().toUpperCase() || bill.currency;
  if (!/^[A-Z]{3}$/.test(payout)) return { error: `Wise Recipient Map Pay Out Currency "${payout}" is not a currency code` };
  if (payout !== bill.currency && !BALANCE_CURRENCIES.includes(bill.currency)) {
    return { error: `can't pay a ${bill.currency} bill out in ${payout}: we hold no ${bill.currency} balance to send from` };
  }
  return { recipientId: id, recipientName: matches[0].recipientName, payoutCurrency: payout };
}

/** The checks on the live Wise recipient that stop the USD-vs-SGD class of mistake. */
export function checkRecipient(recipient: any, bill: Pick<Bill, "currency">, payoutCurrency: string): string | null {
  if (!recipient || typeof recipient !== "object") return "Wise returned no recipient";
  if (recipient.active === false) return "the Wise recipient is no longer active";
  if (recipient.ownedByCustomer === true) return "the Wise recipient is one of our own accounts";
  const currency = String(recipient.currency ?? "").toUpperCase();
  if (currency !== payoutCurrency) {
    return payoutCurrency === bill.currency
      ? `the Wise recipient receives ${currency || "an unknown currency"}, but the bill is in ${bill.currency}`
      : `the Wise recipient receives ${currency || "an unknown currency"}, but the map says pay out in ${payoutCurrency}`;
  }
  if (Number(recipient.profileId ?? recipient.profile) !== WISE_PROFILE_ID) {
    return `the Wise recipient belongs to profile ${recipient.profileId ?? recipient.profile}, not ${WISE_PROFILE_ID}`;
  }
  return null;
}

/**
 * The quote must be for exactly the bill's currency and amount, to the mapped
 * recipient: received in full when paid out in the bill's currency, or sent in
 * full (Wise converts, fee out of it) when the map says pay out in another one.
 * A recipient we could not read must be a Wise account (payOut BALANCE), which
 * takes any currency; anything else unreadable is refused.
 */
export function checkQuote(
  quote: {
    sourceCurrency?: unknown;
    sourceAmount?: unknown;
    targetCurrency?: unknown;
    targetAmount?: unknown;
    targetAccount?: unknown;
    payOut?: string | null;
  },
  bill: Pick<Bill, "currency" | "amountDue">,
  payoutCurrency: string,
  recipientId: string,
  recipientRead: boolean,
): string | null {
  const cur = String(quote.targetCurrency ?? "").toUpperCase();
  if (payoutCurrency === bill.currency) {
    if (cur !== bill.currency || parseAmount(quote.targetAmount) !== bill.amountDue) {
      return `Wise quoted ${cur || "?"} ${quote.targetAmount}, not the bill's ${bill.currency} ${bill.amountDue}`;
    }
  } else {
    const src = String(quote.sourceCurrency ?? "").toUpperCase();
    if (src !== bill.currency || parseAmount(quote.sourceAmount) !== bill.amountDue) {
      return `Wise quoted sending ${src || "?"} ${quote.sourceAmount}, not the bill's ${bill.currency} ${bill.amountDue}`;
    }
    if (cur !== payoutCurrency) return `Wise quoted paying out ${cur || "?"}, not ${payoutCurrency}`;
  }
  if (quote.targetAccount !== undefined && quote.targetAccount !== null && String(quote.targetAccount) !== recipientId) {
    return `Wise quoted to recipient ${quote.targetAccount}, not ${recipientId}`;
  }
  if (!recipientRead && quote.payOut !== "BALANCE") {
    return `recipient ${recipientId} can't be read and isn't a Wise account (payOut ${quote.payOut ?? "?"})`;
  }
  return null;
}

function tableRows(res: any): Record<string, any>[] {
  return ((res?.data ?? []) as any[]).map((r) => (r?.data ?? {}) as Record<string, any>);
}

async function wiseJson(res: Response, what: string): Promise<any> {
  const text = await res.text();
  if (!res.ok) throw new Error(`Wise ${what} failed (${res.status}): ${text.slice(0, 600)}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Wise ${what} returned non-JSON (${res.status}): ${text.slice(0, 300)}`);
  }
}

// --- Workflow ----------------------------------------------------------------
const workflow = defineDurable("xero-bill-approved-to-wise-transfer", async (ctx, rawInput: unknown) => {
  const payload = normalizeInput(rawInput);
  if (isEmptyPing(payload)) {
    console.log("skipping: empty payload (manual test or ping)");
    return { skipped: "empty-payload" };
  }

  // 1. Read the bill off the trigger (free).
  const parsed = parseBill(payload);
  if ("error" in parsed) throw new Error(parsed.error);
  if ("skip" in parsed) {
    console.log(`skipping: ${parsed.skip}`);
    return { skipped: parsed.skip };
  }
  const bill = parsed.bill;
  const label = `${bill.number ?? bill.invoiceId} (${bill.contactName}, ${bill.currency} ${bill.amountDue})`;
  if (bill.amountDue <= 0) {
    console.log(`skipping ${label}: nothing due`);
    return { skipped: "nothing-due", invoiceId: bill.invoiceId };
  }
  if (bill.amountPaid > 0) {
    console.log(`skipping ${label}: already part-paid (${bill.amountPaid}); pay the rest by hand`);
    return { skipped: "part-paid", invoiceId: bill.invoiceId };
  }

  // 2. Stale guard: the only clock read, inside a step.
  const today = await ctx.step("today", async () => Math.floor(Date.now() / 86400000));
  if (bill.updatedDay !== null && today - bill.updatedDay > STALE_DAYS) {
    console.log(`skipping ${label}: last updated ${today - bill.updatedDay} days ago (first poll after enabling?)`);
    return { skipped: "stale", invoiceId: bill.invoiceId };
  }

  // 3. Already handled? (free)
  const seen = await ctx.step("find-prior-transfer", async () =>
    sdk.listTableRecords({
      table: TRANSFERS_TABLE,
      keyMode: "names",
      filters: [{ fieldKey: "Xero Invoice ID", operator: "exact", value: bill.invoiceId }],
      pageSize: 5,
    }),
  );
  const prior = tableRows(seen).find((r) => firstString(r["Wise Transfer ID"]));
  if (prior) {
    console.log(`skipping ${label}: Wise transfer ${prior["Wise Transfer ID"]} already prepared`);
    return { skipped: "already-prepared", invoiceId: bill.invoiceId, wiseTransferId: prior["Wise Transfer ID"] };
  }

  // 4. Which recipient? (free) Unmapped contacts are not paid by transfer.
  const mapRes = await ctx.step("find-recipient-map-rows", async () =>
    sdk.listTableRecords({
      table: RECIPIENT_MAP_TABLE,
      keyMode: "names",
      filters: [{ fieldKey: "Xero Contact ID", operator: "exact", value: bill.contactId }],
      pageSize: 20,
    }),
  );
  const rows: MapRow[] = tableRows(mapRes).map((r) => ({
    contactId: firstString(r["Xero Contact ID"]) ?? "",
    currency: firstString(r["Currency"]) ?? "",
    recipientId: firstString(r["Wise Recipient ID"]),
    recipientName: firstString(r["Wise Recipient Name"]),
    payoutCurrency: firstString(r["Pay Out Currency"]),
  }));
  const pick = pickRecipient(rows, bill);
  if ("error" in pick) throw new Error(`${label}: ${pick.error}. Fix the Wise Recipient Map Table, then re-run.`);
  if ("skip" in pick) {
    console.log(`skipping ${label}: ${pick.skip}`);
    return { skipped: "no-recipient", reason: pick.skip, invoiceId: bill.invoiceId };
  }

  // 5. Read the recipient live and check it receives the currency the map says (1 task).
  //    This is the guard against paying a USD account for an SGD bill. A
  //    Wise-account recipient (Wise-to-Wise, paid into the payee's own Wise
  //    balance in any currency) can't be read through this API: Wise answers
  //    401. For those the bill's currency is checked on the quote instead.
  const recipient = await ctx.step("read-wise-recipient", async () => {
    const res = await sdk.fetch(`${WISE_API}/v2/accounts/${pick.recipientId}`, {
      connection: WISE_CONNECTION,
      method: "GET",
    });
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      return { readable: false as const, status: res.status };
    }
    const r = await wiseJson(res, `GET recipient ${pick.recipientId}`);
    return {
      readable: true as const,
      id: r?.id,
      profileId: r?.profileId ?? r?.profile,
      currency: r?.currency,
      active: r?.active,
      ownedByCustomer: r?.ownedByCustomer,
      name: firstString(r?.name?.fullName, r?.accountHolderName) as string | null,
    };
  });
  if (recipient.readable) {
    const bad = checkRecipient(recipient, bill, pick.payoutCurrency);
    if (bad) {
      throw new Error(
        `${label}: ${bad} (recipient ${pick.recipientId}). No transfer created. ` +
          `Fix the Wise Recipient Map row for this contact and currency, then re-run.`,
      );
    }
  }

  // 6. Quote: the bill's currency and amount, to that recipient (1 task).
  //    Converting rows fix the amount SENT (the bill's), so Wise's fee and
  //    rate come out of it and the payee receives the converted rest.
  const converting = pick.payoutCurrency !== bill.currency;
  const sourceCurrency = converting || BALANCE_CURRENCIES.includes(bill.currency) ? bill.currency : "SGD";
  // payIn BALANCE: Dennis funds from the Wise balance. Without it Wise prices
  // and presents the transfer as bank-transfer funded (higher fee shown, bank
  // transfer suggested as the funding source). payIn alone did not change
  // the funding screen's default: preferredPayIn puts BALANCE first in the
  // quote's payment options, which is what Wise offers first when funding.
  const quote = await ctx.step("create-quote", async () => {
    const res = await sdk.fetch(`${WISE_API}/v3/profiles/${WISE_PROFILE_ID}/quotes`, {
      connection: WISE_CONNECTION,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        converting
          ? {
              sourceCurrency,
              targetCurrency: pick.payoutCurrency,
              sourceAmount: bill.amountDue,
              targetAccount: Number(pick.recipientId),
              payIn: "BALANCE",
              preferredPayIn: "BALANCE",
            }
          : {
              sourceCurrency,
              targetCurrency: bill.currency,
              targetAmount: bill.amountDue,
              targetAccount: Number(pick.recipientId),
              payIn: "BALANCE",
              preferredPayIn: "BALANCE",
            },
      ),
    });
    const q = await wiseJson(res, "create quote");
    if (!q?.id) throw new Error(`Wise quote has no id: ${JSON.stringify(q).slice(0, 300)}`);
    return {
      id: String(q.id),
      sourceCurrency: q.sourceCurrency,
      sourceAmount: q.sourceAmount,
      targetCurrency: q.targetCurrency,
      targetAmount: q.targetAmount,
      targetAccount: q.targetAccount,
      payOut: firstString(q.payOut),
    };
  });
  const badQuote = checkQuote(quote, bill, pick.payoutCurrency, pick.recipientId, recipient.readable);
  if (badQuote) throw new Error(`${label}: ${badQuote}. No transfer created.`);

  // 7. The transfer, UNFUNDED (1 task). customerTransactionId is the Xero
  //    InvoiceID (already a UUID), so Wise itself refuses a second transfer for
  //    the same bill even if the Table row below is lost.
  const reference = transferReference(bill);
  const transfer = await ctx.step("create-transfer", async () => {
    const res = await sdk.fetch(`${WISE_API}/v1/transfers`, {
      connection: WISE_CONNECTION,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        targetAccount: Number(pick.recipientId),
        quoteUuid: quote.id,
        customerTransactionId: bill.invoiceId,
        details: { reference },
      }),
    });
    const t = await wiseJson(res, "create transfer");
    if (!t?.id) throw new Error(`Wise transfer has no id: ${JSON.stringify(t).slice(0, 300)}`);
    return { id: String(t.id), status: firstString(t.status), sourceValue: t.sourceValue, sourceCurrency: t.sourceCurrency };
  });

  // 8. Record it (free). A Table error is logged, not thrown: the transfer exists,
  //    and Wise's customerTransactionId still blocks a duplicate.
  await ctx.step("record-transfer-row", async () => {
    try {
      await sdk.createTableRecords({
        table: TRANSFERS_TABLE,
        keyMode: "names",
        records: [
          {
            data: {
              "Xero Invoice ID": bill.invoiceId,
              "Bill Number": bill.number ?? "",
              "Xero Contact Name": bill.contactName,
              Currency: bill.currency,
              Amount: bill.amountDue,
              "Wise Transfer ID": transfer.id,
              "Wise Recipient ID": pick.recipientId,
              Outcome: converting
                ? `prepared (${transfer.status ?? "unfunded"}), paid out in ${pick.payoutCurrency} ~${quote.targetAmount}`
                : `prepared (${transfer.status ?? "unfunded"})`,
            },
          },
        ],
      });
      return { recorded: true };
    } catch (e) {
      console.log(`WARNING: Table write failed (${(e as Error).message}); Wise transfer ${transfer.id} stands`);
      return { recorded: false };
    }
  });

  console.log(
    `prepared Wise transfer ${transfer.id} for ${label} to recipient ${pick.recipientId} ` +
      `(${(recipient.readable ? recipient.name : null) ?? pick.recipientName ?? "Wise account"}), reference "${reference}". Fund it in Wise.`,
  );
  return {
    outcome: "transfer-prepared",
    invoiceId: bill.invoiceId,
    bill: bill.number,
    contact: bill.contactName,
    currency: bill.currency,
    amount: bill.amountDue,
    wiseRecipientId: pick.recipientId,
    payoutCurrency: pick.payoutCurrency,
    payoutAmount: quote.targetAmount,
    wiseTransferId: transfer.id,
    wiseStatus: transfer.status,
    sourceCurrency: transfer.sourceCurrency ?? sourceCurrency,
    reference,
  };
});

export default workflow;
