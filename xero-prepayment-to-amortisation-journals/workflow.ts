// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/xero-prepayment-to-amortisation-journals
//
// A payment coded to 620 Prepayments in Xero -> the monthly journals that
// release it to expense (Dr expense, Cr 620), one Xero call for the whole
// schedule.
//
// Three deployments share this file:
//   - poll-bank-transactions: Xero New Bank Transaction (Spend Money, the
//     usual card payment once reconciled), every 15 minutes.
//   - poll-bills-authorised: Xero New Bill, AUTHORISED (bills and expense
//     claims, which Xero keeps as bills from contact "Dennis Chiuten").
//   - notion-approved: Notion "Prepayment Schedules" row whose Status changed.
//
// A vendor in the "Prepayment Vendor Map" Table (expense account, months,
// release day) is posted straight away and Dennis gets a Slack DM. Anything
// else (unknown vendor, non-SGD, amount far from usual, odd lines) becomes a
// "Needs review" row in Prepayment Schedules; the Prepayment Schedule Agent
// (a Notion Custom Agent) proposes the account and period there, Dennis sets
// Status to Approved, and the notion-approved deployment posts the journals
// and, if ticked, adds the vendor to the map.
import { defineDurable } from "@zapier/zapier-durable";
import { createZapierSdk } from "@zapier/zapier-sdk";

const sdk = createZapierSdk();

// --- Bindings --------------------------------------------------------------
const XERO_CONNECTION = "xero_wf";
const NOTION_CONNECTION = "notion_wf";
const SLACK_CONNECTION = "slack_wf";
const XERO_TENANT = "62699a8c-3351-40e8-9265-bdca5e037b03";
const XERO_API = "https://api.xero.com/api.xro/2.0";
const NOTION_API = "https://api.notion.com/v1";
const NOTION_VERSION = "2026-12-01";
/** Dennis's Slack user id (DM target), as in new-authentication-alert. */
const SLACK_DM_TARGET = "U07SZ8SA760";

/** Prepayment Schedules (Notion), inside the Database Wiki. */
const SCHEDULES_DS = "43991b07-11ac-814a-b162-000b58b76a71";
/** "Prepayment Vendor Map": Match, Vendor, Expense Account, Months, Release Day, Typical Amount SGD, Notes. */
const VENDOR_MAP_TABLE = "01MA176FS7ZC8XRK9406MW4YZH";
/** "Prepayments Processed": one row per Xero payment handled (the dedupe). */
const PROCESSED_TABLE = "01MA176HF6KD5E105TJZ4K4PXA";

const PREPAYMENTS_ACCOUNT = "620";
/** Release journals go straight to POSTED: Dennis chose that for known vendors
 *  (2026-12-17), and an approved review row is his explicit go-ahead. */
const JOURNAL_STATUS = "POSTED";
/**
 * Payments Xero last updated before this are not handled here. Everything
 * before the Zap went live (Bullet 16 Dec 2026, Lenny's, Zapier, Scheduled...)
 * already has its journals, done by hand.
 */
const UPDATED_FLOOR = "2026-12-17";
/** A known vendor's amount further than this from its Typical Amount goes to review (plan change?). */
const TYPICAL_TOLERANCE = 0.25;
const MAX_MONTHS = 60;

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
  return Number.isFinite(n) ? n : null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export function daysFromCivil(y: number, m: number, d: number): number {
  const yy = y - (m <= 2 ? 1 : 0);
  const era = Math.floor(yy / 400);
  const yoe = yy - era * 400;
  const mp = (m + 9) % 12;
  const doy = Math.floor((153 * mp + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

export function civilFromDays(z: number): { y: number; m: number; d: number } {
  z += 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  return { y: yoe + era * 400 + (m <= 2 ? 1 : 0), m, d };
}

export function daysInMonth(y: number, m: number): number {
  return [31, (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
}

const pad = (n: number) => String(n).padStart(2, "0");
export const isoDate = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;

/** Xero's "/Date(1793404800000+0000)/", "2026-12-16T00:00:00" or a bare date -> "YYYY-MM-DD". */
export function toIsoDate(v: unknown): string | null {
  const s = firstString(v);
  if (!s) return null;
  const ms = /\/Date\((-?\d+)/.exec(s);
  if (ms) {
    const c = civilFromDays(Math.floor(Number(ms[1]) / 86400000));
    return isoDate(c.y, c.m, c.d);
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  return iso ? `${iso[1]}-${iso[2]}-${iso[3]}` : null;
}

function splitDate(iso: string): { y: number; m: number; d: number } {
  const [y, m, d] = iso.split("-").map(Number);
  return { y, m, d };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const monthLabel = (iso: string) => {
  const { y, m } = splitDate(iso);
  return `${MONTHS[m - 1]} ${y}`;
};

export type ReleaseDay = "month-end" | "same-day";

/** "payment-day", "Same day each month", "same-day" -> same-day; "month-end", "Month-end" -> month-end. */
export function parseReleaseDay(v: unknown): ReleaseDay | null {
  const s = (firstString(v) ?? "").toLowerCase();
  if (!s) return null;
  if (s.includes("end")) return "month-end";
  if (s.includes("same") || s.includes("payment")) return "same-day";
  return null;
}

/** The first journal's date for a payment: the payment date itself, or the last day of its month. */
export function firstReleaseFor(paymentDate: string, releaseDay: ReleaseDay): string {
  const { y, m, d } = splitDate(paymentDate);
  return releaseDay === "month-end" ? isoDate(y, m, daysInMonth(y, m)) : isoDate(y, m, d);
}

export interface Release {
  date: string;
  amount: number;
}

/**
 * Equal monthly releases in whole cents, the rounding difference in the last
 * one (the Bullet pattern: 249.66 over 12 = 11 x 20.81 + 20.75). Month-end
 * schedules land on each month's last day; same-day ones on firstRelease's day,
 * clamped to short months (31 Jan -> 28 Feb).
 */
export function buildSchedule(total: number, months: number, firstRelease: string, releaseDay: ReleaseDay): Release[] {
  if (!Number.isInteger(months) || months < 1 || months > MAX_MONTHS) throw new Error(`months ${months} must be a whole number 1-${MAX_MONTHS}`);
  const cents = Math.round(total * 100);
  if (cents <= 0) throw new Error(`amount ${total} must be positive`);
  const per = Math.round(cents / months);
  const last = cents - per * (months - 1);
  if (per <= 0 || last <= 0) throw new Error(`amount ${total} is too small to spread over ${months} months`);
  const start = splitDate(firstRelease);
  const out: Release[] = [];
  for (let i = 0; i < months; i++) {
    const mi = start.m - 1 + i;
    const y = start.y + Math.floor(mi / 12);
    const m = (mi % 12) + 1;
    const dim = daysInMonth(y, m);
    const d = releaseDay === "month-end" ? dim : Math.min(start.d, dim);
    out.push({ date: isoDate(y, m, d), amount: (i === months - 1 ? last : per) / 100 });
  }
  return out;
}

export interface JournalSpec {
  vendor: string;
  account: string;
  sourceRef: string;
  url: string | null;
}

/** POST /ManualJournals body: Dr expense, Cr 620, one journal per release. */
export function buildJournals(schedule: Release[], spec: JournalSpec): Record<string, unknown>[] {
  const n = schedule.length;
  return schedule.map((r, i) => ({
    Date: r.date,
    Status: JOURNAL_STATUS,
    Narration: `${spec.vendor} prepayment release - ${monthLabel(r.date)} (${i + 1}/${n}) - ${spec.sourceRef}`.slice(0, 500),
    LineAmountTypes: "NoTax",
    ...(spec.url ? { Url: spec.url } : {}),
    JournalLines: [
      { Description: `${spec.vendor} - release ${i + 1}/${n}`, LineAmount: r.amount, AccountCode: spec.account, TaxType: "NONE" },
      { Description: `${spec.vendor} - prepayment release`, LineAmount: -r.amount, AccountCode: PREPAYMENTS_ACCOUNT, TaxType: "NONE" },
    ],
  }));
}

export interface Payment {
  sourceType: "Bank transaction" | "Bill";
  id: string;
  date: string;
  updated: string | null;
  contactName: string;
  currency: string;
  /** Amount coded to 620, net of tax, in the payment currency. */
  amount: number;
  /** Same in SGD; null when a foreign amount has no usable rate. */
  amountSgd: number | null;
  rate: number | null;
  descriptions: string[];
  lineCount: number;
  reference: string;
  url: string;
}

/** What a 620 line puts on the account: LineAmount less tax when amounts are tax-inclusive. */
export function netLineAmount(line: any, lineAmountTypes: string): number | null {
  const amt = parseAmount(line?.LineAmount);
  if (amt === null) return null;
  if (lineAmountTypes === "Inclusive") return amt - (parseAmount(line?.TaxAmount) ?? 0);
  return amt;
}

/**
 * The Xero bank transaction or bill the trigger delivered. { skip } for
 * anything that is not a payment coded to 620 (the vast majority, free);
 * { error } for a 620 payment whose money can't be read, never guessed at.
 */
export function parsePayment(p: any): { payment: Payment } | { skip: string } | { error: string } {
  const isBank = typeof p?.BankTransactionID === "string";
  const isBill = typeof p?.InvoiceID === "string";
  if (!isBank && !isBill) return { error: `Unrecognised Xero payload: keys ${Object.keys(p ?? {}).slice(0, 20).join(", ")}` };
  const lines: any[] = Array.isArray(p.LineItems) ? p.LineItems : [];
  const prepay = lines.filter((l) => firstString(l?.AccountCode) === PREPAYMENTS_ACCOUNT);
  if (prepay.length === 0) return { skip: "no line coded to 620" };

  const type = firstString(p.Type);
  const status = firstString(p.Status);
  if (isBank && type !== "SPEND") return { skip: `bank transaction Type ${type} (only SPEND is a prepayment paid)` };
  if (isBill && type !== "ACCPAY") return { skip: `invoice Type ${type} (only bills)` };
  if (isBank && status !== "AUTHORISED") return { skip: `bank transaction Status ${status}` };
  if (isBill && status !== "AUTHORISED" && status !== "PAID") return { skip: `bill Status ${status}` };

  const id = (isBank ? p.BankTransactionID : p.InvoiceID) as string;
  const date = toIsoDate(p.DateString) ?? toIsoDate(p.Date);
  const currency = (firstString(p.CurrencyCode) ?? "").toUpperCase();
  const lat = firstString(p.LineAmountTypes) ?? "Exclusive";
  const nets = prepay.map((l) => netLineAmount(l, lat));
  const problems: string[] = [];
  if (!date) problems.push("no readable Date");
  if (!/^[A-Z]{3}$/.test(currency)) problems.push(`CurrencyCode "${currency || "missing"}"`);
  if (nets.some((n) => n === null)) problems.push("a 620 line with no readable LineAmount");
  if (problems.length) return { error: `${isBank ? "Bank transaction" : "Bill"} ${id}: ${problems.join("; ")}` };

  const amount = round2(nets.reduce((a: number, b) => a + (b as number), 0));
  const rate = parseAmount(p.CurrencyRate);
  const amountSgd = currency === "SGD" ? amount : rate && rate > 0 ? round2(amount / rate) : null;
  const contactName = firstString(p.Contact?.Name) ?? "";
  return {
    payment: {
      sourceType: isBank ? "Bank transaction" : "Bill",
      id,
      date: date as string,
      updated: toIsoDate(p.UpdatedDateUTC),
      contactName,
      currency,
      amount,
      amountSgd,
      rate: currency === "SGD" ? 1 : rate,
      descriptions: prepay.map((l) => firstString(l?.Description) ?? "").filter(Boolean),
      lineCount: prepay.length,
      reference: isBill
        ? firstString(p.InvoiceNumber, p.Reference) ?? `bill ${id.slice(0, 8)}`
        : `${firstString(p.Reference) ?? "Spend Money"} ${date}`,
      url: isBank
        ? `https://go.xero.com/Bank/ViewTransaction.aspx?bankTransactionID=${id}`
        : `https://go.xero.com/AccountsPayable/View.aspx?InvoiceID=${id}`,
    },
  };
}

export interface MapRow {
  match: string;
  vendor: string;
  account: string;
  months: number | null;
  releaseDay: ReleaseDay | null;
  typical: number | null;
}

/**
 * The vendor map row for a payment: its Match text (case-insensitive) must
 * appear in the Xero contact name or a 620 line description. The longest
 * match wins; a second match that would book differently is ambiguous.
 */
export function matchVendor(rows: MapRow[], contactName: string, descriptions: string[]): { row: MapRow } | { none: true } | { ambiguous: string } {
  const hay = [contactName, ...descriptions].map((s) => s.toLowerCase());
  const hits = rows.filter((r) => r.match && hay.some((h) => h.includes(r.match.toLowerCase())));
  if (hits.length === 0) return { none: true };
  hits.sort((a, b) => b.match.length - a.match.length);
  const best = hits[0];
  const clash = hits.find(
    (h) => h !== best && !best.match.toLowerCase().includes(h.match.toLowerCase()) &&
      (h.account !== best.account || h.months !== best.months || h.releaseDay !== best.releaseDay),
  );
  if (clash) return { ambiguous: `matches both "${best.match}" (${best.vendor}) and "${clash.match}" (${clash.vendor})` };
  return { row: best };
}

/** Why a payment can't be posted without a person looking at it; [] = post it. */
export function reviewReasons(pay: Payment, row: MapRow | null): string[] {
  const out: string[] = [];
  if (!row) out.push("vendor not in the Prepayment Vendor Map");
  if (pay.currency !== "SGD") {
    out.push(
      pay.amountSgd === null
        ? `paid in ${pay.currency} with no exchange rate on the transaction; fill in Amount (SGD) from the 620 balance`
        : `paid in ${pay.currency}; Amount (SGD) converted at Xero's rate ${pay.rate}, check it against what 620 received`,
    );
  }
  if (pay.amount <= 0) out.push(`620 amount is ${pay.amount}, not a payment`);
  if (row) {
    if (!/^\d{3,4}$/.test(row.account)) out.push(`vendor map Expense Account "${row.account}" is not an account code`);
    if (row.months === null || !Number.isInteger(row.months) || row.months < 1 || row.months > MAX_MONTHS) out.push(`vendor map Months "${row.months}" unusable`);
    if (row.releaseDay === null) out.push("vendor map Release Day must be month-end or payment-day");
    if (row.typical && pay.amountSgd !== null && Math.abs(pay.amountSgd - row.typical) / row.typical > TYPICAL_TOLERANCE) {
      out.push(`S$${pay.amountSgd.toFixed(2)} is more than ${TYPICAL_TOLERANCE * 100}% away from the usual S$${row.typical.toFixed(2)} (plan or seat change?)`);
    }
  }
  return out;
}

const fmt = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function scheduleSummary(s: Release[]): string {
  const first = s[0];
  const last = s[s.length - 1];
  const day = s.length > 1 && s.every((r) => r.date.slice(8) === first.date.slice(8)) ? ` on the ${Number(first.date.slice(8))}th` : "";
  const per = s.length > 1 && last.amount !== first.amount ? `${s.length} × ${fmt(first.amount)} (last ${fmt(last.amount)})` : `${s.length} × ${fmt(first.amount)}`;
  return `${per}, ${monthLabel(first.date)} – ${monthLabel(last.date)}${day || (s.length > 1 ? ", month-end" : "")}`;
}

function tableRows(res: any): Record<string, any>[] {
  return ((res?.data ?? []) as any[]).map((r) => ({ __id: r?.id, ...((r?.data ?? {}) as Record<string, any>) }));
}

export function mapRowFromTable(r: Record<string, any>): MapRow {
  const months = parseAmount(r["Months"]);
  return {
    match: (firstString(r["Match"]) ?? "").toLowerCase(),
    vendor: firstString(r["Vendor"], r["Match"]) ?? "",
    account: firstString(r["Expense Account"]) ?? "",
    months: months === null ? null : months,
    releaseDay: parseReleaseDay(r["Release Day"]),
    typical: parseAmount(r["Typical Amount SGD"]),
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

/** Inputs for one `_zap_raw_request` POST /ManualJournals. The runAction itself
 *  is written out in each ctx.step, where the publish analyzer can see it. */
export function journalsRequest(journals: Record<string, unknown>[], idempotencyKey: string): Record<string, unknown> {
  return {
    method: "POST",
    url: `${XERO_API}/ManualJournals`,
    fail_on_errors: true,
    headers: {
      "Xero-Tenant-Id": XERO_TENANT,
      Accept: "application/json",
      "Content-Type": "application/json",
      // Xero replays the first response for a repeated key, so a retried step
      // (or a twice-delivered Notion edit) can't post the schedule twice.
      "Idempotency-Key": idempotencyKey.slice(0, 128),
    },
    body: JSON.stringify({ ManualJournals: journals }),
  };
}

function journalIds(res: any): string[] {
  const body = xeroBody(res);
  return ((body?.ManualJournals ?? []) as any[]).map((j) => firstString(j?.ManualJournalID)).filter((x): x is string => !!x);
}

export const journalLink = (id: string) => `https://go.xero.com/Journal/View.aspx?invoiceID=${id}`;

// --- Notion review rows --------------------------------------------------------
const plain = (rt: any): string => (Array.isArray(rt) ? rt.map((t) => t?.plain_text ?? t?.text?.content ?? "").join("") : "");

/** The fields of a Prepayment Schedules page (raw Notion API shape). */
export interface ReviewRow {
  pageId: string;
  status: string;
  vendor: string;
  sourceType: string;
  xeroId: string;
  xeroLink: string | null;
  amountSgd: number | null;
  account: string;
  months: number | null;
  firstRelease: string | null;
  releaseDay: ReleaseDay | null;
  matchText: string;
  addToMap: boolean;
  description: string;
}

export function parseReviewPage(page: any): ReviewRow {
  const p = page?.properties ?? {};
  return {
    pageId: String(page?.id ?? ""),
    status: firstString(p["Status"]?.status?.name) ?? "",
    vendor: plain(p["Vendor"]?.rich_text) || plain(p["Name"]?.title),
    sourceType: firstString(p["Source"]?.select?.name) ?? "",
    xeroId: plain(p["Xero ID"]?.rich_text).trim(),
    xeroLink: firstString(p["Xero link"]?.url),
    amountSgd: typeof p["Amount (SGD)"]?.number === "number" ? p["Amount (SGD)"].number : null,
    account: plain(p["Expense account"]?.rich_text).trim(),
    months: typeof p["Months"]?.number === "number" ? p["Months"].number : null,
    firstRelease: toIsoDate(p["First release"]?.date?.start),
    releaseDay: parseReleaseDay(p["Release day"]?.select?.name),
    matchText: plain(p["Match text"]?.rich_text).trim().toLowerCase(),
    addToMap: p["Add to vendor map"]?.checkbox === true,
    description: plain(p["Description"]?.rich_text),
  };
}

/** What stops an approved row from becoming journals; [] = good to post. */
export function approvalProblems(r: ReviewRow): string[] {
  const out: string[] = [];
  if (!r.xeroId) out.push("Xero ID is empty");
  if (r.amountSgd === null || r.amountSgd <= 0) out.push("Amount (SGD) must be a positive number");
  if (!/^\d{3,4}$/.test(r.account)) out.push(`Expense account "${r.account}" is not a Xero account code`);
  if (r.account === PREPAYMENTS_ACCOUNT) out.push("Expense account can't be 620 itself");
  if (r.months === null || !Number.isInteger(r.months) || r.months < 1 || r.months > MAX_MONTHS) out.push(`Months must be a whole number 1-${MAX_MONTHS}`);
  if (!r.firstRelease) out.push("First release date is empty");
  if (!r.releaseDay) out.push("Release day is empty");
  if (r.addToMap && !r.matchText) out.push("Add to vendor map is ticked but Match text is empty");
  return out;
}

/** The trigger item for a Prepayment Schedules page, or null when the payload is something else. */
export function notionItem(p: any): { pageId: string; status: string | null } | null {
  if (p?.object !== "page") return null;
  const ds = String(p?.parent?.data_source_id ?? "").replace(/-/g, "");
  if (ds !== SCHEDULES_DS.replace(/-/g, "")) return null;
  const raw = p?.properties?.Status;
  const status = typeof raw === "string" ? raw : firstString(raw?.status?.name, raw?.name);
  return { pageId: String(p.id), status };
}

// --- Workflow ----------------------------------------------------------------
const workflow = defineDurable("xero-prepayment-to-amortisation-journals", async (ctx, rawInput: unknown) => {
  let payload: any = normalizeInput(rawInput);
  if (isEmptyPing(payload)) {
    console.log("skipping: empty payload (manual test or ping)");
    return { skipped: "empty-payload" };
  }
  // A manual run may wrap a payload as {"dryRun": true, "payload": {...}}:
  // everything is computed and nothing is written (Table reads only).
  const dryRun = payload?.dryRun === true;
  if (dryRun && payload.payload) payload = normalizeInput(payload.payload);

  // ===== notion-approved: a Prepayment Schedules row changed ====================
  const item = notionItem(payload);
  if (item) {
    if (item.status !== "Approved") {
      console.log(`skipping: row ${item.pageId} Status is ${item.status ?? "empty"}, not Approved`);
      return { skipped: "not-approved", status: item.status };
    }

    // Fresh read before a one-shot write (1 task): the trigger item is a
    // snapshot, and the journals can only be voided once posted.
    const page = await ctx.step("read-review-row", async () => {
      const res = await sdk.fetch(`${NOTION_API}/pages/${item.pageId}`, {
        connection: NOTION_CONNECTION,
        method: "GET",
        headers: { "Notion-Version": NOTION_VERSION },
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`Notion GET page ${item.pageId} failed (${res.status}): ${text.slice(0, 400)}`);
      return parseReviewPage(JSON.parse(text));
    });
    if (page.status !== "Approved") {
      console.log(`skipping: row ${page.pageId} is now ${page.status}`);
      return { skipped: "no-longer-approved", status: page.status };
    }
    const problems = approvalProblems(page);
    if (problems.length) {
      throw new Error(`Prepayment Schedules row "${page.vendor}" can't be posted: ${problems.join("; ")}. Fix the row and set Status to Approved again.`);
    }

    const seen = await ctx.step("find-processed-row", async () =>
      tableRows(await sdk.listTableRecords({
        table: PROCESSED_TABLE,
        keyMode: "names",
        filters: [{ fieldKey: "Source ID", operator: "exact", value: page.xeroId }],
        pageSize: 5,
      })),
    );
    const posted = seen.find((r) => firstString(r["Outcome"]) === "posted");
    if (posted) {
      console.log(`skipping: journals for ${page.xeroId} already posted (${posted["Journal IDs"]})`);
      return { skipped: "already-posted", xeroId: page.xeroId, journalIds: posted["Journal IDs"] };
    }

    const schedule = buildSchedule(page.amountSgd as number, page.months as number, page.firstRelease as string, page.releaseDay as ReleaseDay);
    const journals = buildJournals(schedule, {
      vendor: page.vendor || "Prepayment",
      account: page.account,
      sourceRef: page.description.split("\n")[0]?.slice(0, 80) || page.xeroId.slice(0, 8),
      url: page.xeroLink,
    });
    if (dryRun) return { dryRun: true, path: "approved", row: page, schedule, journals };

    // One call for the whole schedule (1 task).
    const created = await ctx.step("post-journals-approved", async () => {
      const res = await sdk.runAction({
        appKey: "XeroCLIAPI",
        actionType: "write",
        actionKey: "_zap_raw_request",
        connection: XERO_CONNECTION,
        inputs: journalsRequest(journals, `prepay-${page.xeroId}`),
      });
      const ids = journalIds(res);
      if (ids.length !== journals.length) throw new Error(`Xero returned ${ids.length} journal ids for ${journals.length} journals`);
      return ids;
    });

    await ctx.step("record-processed-approved", async () => {
      const data = { "Source ID": page.xeroId, "Source Type": page.sourceType, Vendor: page.vendor, "Amount SGD": page.amountSgd, Outcome: "posted", "Journal IDs": created.join(", "), "Notion Page ID": page.pageId };
      try {
        const existing = seen[0];
        if (existing?.__id) await sdk.updateTableRecords({ table: PROCESSED_TABLE, keyMode: "names", records: [{ id: String(existing.__id), data }] });
        else await sdk.createTableRecords({ table: PROCESSED_TABLE, keyMode: "names", records: [{ data }] });
        return { recorded: true };
      } catch (e) {
        console.log(`WARNING: Processed Table write failed (${(e as Error).message}); journals stand`);
        return { recorded: false };
      }
    });

    let mapped: string | null = null;
    if (page.addToMap) {
      mapped = await ctx.step("upsert-vendor-map", async () => {
        const data = {
          Match: page.matchText,
          Vendor: page.vendor,
          "Expense Account": page.account,
          Months: page.months,
          "Release Day": page.releaseDay === "month-end" ? "month-end" : "payment-day",
          "Typical Amount SGD": page.amountSgd,
          Notes: `Added on approval of Prepayment Schedules row ${page.pageId}.`,
        };
        try {
          const found = tableRows(await sdk.listTableRecords({
            table: VENDOR_MAP_TABLE,
            keyMode: "names",
            filters: [{ fieldKey: "Match", operator: "exact", value: page.matchText }],
            pageSize: 5,
          }));
          if (found[0]?.__id) {
            await sdk.updateTableRecords({ table: VENDOR_MAP_TABLE, keyMode: "names", records: [{ id: String(found[0].__id), data }] });
            return "updated";
          }
          await sdk.createTableRecords({ table: VENDOR_MAP_TABLE, keyMode: "names", records: [{ data }] });
          return "added";
        } catch (e) {
          console.log(`WARNING: vendor map write failed (${(e as Error).message}); add "${page.matchText}" by hand`);
          return "failed";
        }
      });
    }

    // Mark the row done (1 task). This edit re-fires the trigger, which skips (not Approved).
    await ctx.step("mark-row-done", async () => {
      const res = await sdk.fetch(`${NOTION_API}/pages/${page.pageId}`, {
        connection: NOTION_CONNECTION,
        method: "PATCH",
        headers: { "Notion-Version": NOTION_VERSION, "Content-Type": "application/json" },
        body: JSON.stringify({
          properties: {
            Status: { status: { name: "Journals created" } },
            "Journal IDs": { rich_text: [{ type: "text", text: { content: created.join(", ").slice(0, 1900) } }] },
          },
        }),
      });
      if (!res.ok) throw new Error(`Notion PATCH ${page.pageId} failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
      return { ok: true };
    });

    console.log(`posted ${created.length} journals for ${page.vendor} (${page.xeroId}): ${scheduleSummary(schedule)}; vendor map ${mapped ?? "unchanged"}`);
    return { outcome: "posted-on-approval", xeroId: page.xeroId, vendor: page.vendor, account: page.account, schedule: scheduleSummary(schedule), journalIds: created, vendorMap: mapped };
  }

  // ===== poll-bank-transactions / poll-bills-authorised =========================
  const parsed = parsePayment(payload);
  if ("error" in parsed) throw new Error(parsed.error);
  if ("skip" in parsed) {
    console.log(`skipping: ${parsed.skip}`);
    return { skipped: parsed.skip };
  }
  const pay = parsed.payment;
  const label = `${pay.sourceType} ${pay.reference} (${pay.contactName}, ${pay.currency} ${pay.amount} to 620)`;
  if (!pay.updated || pay.updated < UPDATED_FLOOR) {
    console.log(`skipping ${label}: last updated ${pay.updated ?? "?"}, before ${UPDATED_FLOOR} (handled by hand)`);
    return { skipped: "before-floor", id: pay.id };
  }

  const seen = await ctx.step("find-processed", async () =>
    tableRows(await sdk.listTableRecords({
      table: PROCESSED_TABLE,
      keyMode: "names",
      filters: [{ fieldKey: "Source ID", operator: "exact", value: pay.id }],
      pageSize: 5,
    })),
  );
  if (seen.length) {
    console.log(`skipping ${label}: already handled (${seen[0]["Outcome"]})`);
    return { skipped: "already-handled", id: pay.id, outcome: seen[0]["Outcome"] };
  }

  const mapRows = await ctx.step("read-vendor-map", async () =>
    tableRows(await sdk.listTableRecords({ table: VENDOR_MAP_TABLE, keyMode: "names", pageSize: 500 })).map(mapRowFromTable),
  );
  const m = matchVendor(mapRows, pay.contactName, pay.descriptions);
  const row = "row" in m ? m.row : null;
  const reasons = "ambiguous" in m ? [`vendor match is ambiguous: ${m.ambiguous}`] : reviewReasons(pay, row);

  // ----- Known vendor: post now ------------------------------------------------
  if (row && reasons.length === 0) {
    const releaseDay = row.releaseDay as ReleaseDay;
    const schedule = buildSchedule(pay.amountSgd as number, row.months as number, firstReleaseFor(pay.date, releaseDay), releaseDay);
    const journals = buildJournals(schedule, { vendor: row.vendor, account: row.account, sourceRef: pay.reference, url: pay.url });
    if (dryRun) return { dryRun: true, path: "known", payment: pay, vendor: row, schedule, journals };

    const ids = await ctx.step("post-journals", async () => {
      const res = await sdk.runAction({
        appKey: "XeroCLIAPI",
        actionType: "write",
        actionKey: "_zap_raw_request",
        connection: XERO_CONNECTION,
        inputs: journalsRequest(journals, `prepay-${pay.id}`),
      });
      const got = journalIds(res);
      if (got.length !== journals.length) throw new Error(`Xero returned ${got.length} journal ids for ${journals.length} journals`);
      return got;
    });

    await ctx.step("record-processed", async () => {
      try {
        await sdk.createTableRecords({
          table: PROCESSED_TABLE,
          keyMode: "names",
          records: [{ data: { "Source ID": pay.id, "Source Type": pay.sourceType, Vendor: row.vendor, "Amount SGD": pay.amountSgd, Outcome: "posted", "Journal IDs": ids.join(", ") } }],
        });
        return { recorded: true };
      } catch (e) {
        console.log(`WARNING: Processed Table write failed (${(e as Error).message}); journals stand (Xero's Idempotency-Key still blocks a repeat)`);
        return { recorded: false };
      }
    });

    const text =
      `:receipt: *Prepayment journals posted* for <${pay.url}|${row.vendor}> S$${fmt(pay.amountSgd as number)} (${pay.date})\n` +
      `Dr ${row.account} / Cr 620: ${scheduleSummary(schedule)}. <${journalLink(ids[0])}|First journal>`;
    await ctx.step("dm-dennis", async () =>
      sdk.runAction({
        appKey: "SlackCLIAPI",
        actionType: "write",
        actionKey: "direct_message",
        connection: SLACK_CONNECTION,
        inputs: { channel: SLACK_DM_TARGET, text, send_multi: "no", as_bot: "yes", add_edit_link: "no", unfurl: "no", link_names: "no" },
      }),
    );
    console.log(`posted ${ids.length} journals for ${label}: ${scheduleSummary(schedule)}`);
    return { outcome: "posted", id: pay.id, vendor: row.vendor, account: row.account, schedule: scheduleSummary(schedule), journalIds: ids };
  }

  // ----- Anything else: a review row for the agent and Dennis --------------------
  const isClaim = /dennis chiuten/i.test(pay.contactName);
  const vendor = row?.vendor ?? (isClaim ? (pay.descriptions[0] ?? pay.contactName) : pay.contactName) ?? "Unknown vendor";
  const releaseDay: ReleaseDay = row?.releaseDay ?? "month-end";
  const props: Record<string, unknown> = {
    "properties|||Name|||title": `${vendor} - ${pay.currency} ${fmt(pay.amount)} - ${pay.date}`.slice(0, 200),
    "properties|||Vendor|||rich_text": vendor,
    "properties|||Source|||select": pay.sourceType,
    "properties|||Xero ID|||rich_text": pay.id,
    "properties|||Xero link|||url": pay.url,
    "properties|||Currency|||rich_text": pay.currency,
    "properties|||Description|||rich_text": [pay.reference, ...pay.descriptions, isClaim ? `Expense claim by ${pay.contactName}` : ""].filter(Boolean).join("\n").slice(0, 1900),
    "properties|||Review reason|||rich_text": reasons.join("; ").slice(0, 1900),
    "properties|||Release day|||select": releaseDay === "month-end" ? "Month-end" : "Same day each month",
    "properties|||Add to vendor map|||checkbox": !row,
    "properties|||Match text|||rich_text": row?.match ?? (isClaim ? "" : pay.contactName.toLowerCase()),
    use_zapier_datetime_fields: true,
    "properties|||Payment date|||date__start": pay.date,
    "properties|||First release|||date__start": firstReleaseFor(pay.date, releaseDay),
  };
  if (pay.amountSgd !== null) props["properties|||Amount (SGD)|||number"] = pay.amountSgd;
  if (pay.currency !== "SGD") props["properties|||Original amount|||number"] = pay.amount;
  if (row?.account) props["properties|||Expense account|||rich_text"] = row.account;
  props["properties|||Months|||number"] = row?.months ?? 12;
  if (dryRun) return { dryRun: true, path: "review", payment: pay, reasons, props };

  // Repo rule 5: apply the default template if the data source has one (1 task).
  const pageId = await ctx.step("create-review-row", async () => {
    const inputs = { datasource: SCHEDULES_DS, ...props };
    let res: any;
    try {
      res = await sdk.runAction({
        appKey: "NotionCLIAPI",
        actionType: "write",
        actionKey: "create_database_item",
        connection: NOTION_CONNECTION,
        inputs: { ...inputs, template_mode: "default" },
      });
    } catch (err) {
      if (!/no default template/i.test(String((err as Error)?.message ?? err))) throw err;
      res = await sdk.runAction({
        appKey: "NotionCLIAPI",
        actionType: "write",
        actionKey: "create_database_item",
        connection: NOTION_CONNECTION,
        inputs,
      });
    }
    const first = Array.isArray(res?.data) ? res.data[0] : res?.data ?? res;
    const id = firstString(first?.id);
    if (!id) throw new Error("Prepayment Schedules row creation returned no page id");
    return id;
  });

  await ctx.step("record-processed-review", async () => {
    try {
      await sdk.createTableRecords({
        table: PROCESSED_TABLE,
        keyMode: "names",
        records: [{ data: { "Source ID": pay.id, "Source Type": pay.sourceType, Vendor: vendor, "Amount SGD": pay.amountSgd, Outcome: "review", "Notion Page ID": pageId } }],
      });
      return { recorded: true };
    } catch (e) {
      console.log(`WARNING: Processed Table write failed (${(e as Error).message}); a redelivery would add a second review row`);
      return { recorded: false };
    }
  });

  const pageUrl = `https://www.notion.so/${pageId.replace(/-/g, "")}`;
  const text =
    `:mag: *Prepayment needs review*: <${pay.url}|${vendor}> ${pay.currency} ${fmt(pay.amount)} coded to 620 (${pay.date}).\n` +
    `${reasons.join("; ")}.\nThe Prepayment Schedule Agent will propose an account and period in <${pageUrl}|Prepayment Schedules>; set Status to Approved to post the journals.`;
  await ctx.step("dm-dennis-review", async () =>
    sdk.runAction({
      appKey: "SlackCLIAPI",
      actionType: "write",
      actionKey: "direct_message",
      connection: SLACK_CONNECTION,
      inputs: { channel: SLACK_DM_TARGET, text, send_multi: "no", as_bot: "yes", add_edit_link: "no", unfurl: "no", link_names: "no" },
    }),
  );
  console.log(`review row ${pageId} for ${label}: ${reasons.join("; ")}`);
  return { outcome: "review", id: pay.id, vendor, reasons, notionPageId: pageId };
});

export default workflow;
