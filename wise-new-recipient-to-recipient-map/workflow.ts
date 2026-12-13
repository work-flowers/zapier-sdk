// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/wise-new-recipient-to-recipient-map
//
// New Wise recipient -> a row in the "Wise Recipient Map" Zapier Table, with the
// Wise side filled in (recipient id, name, currency) and the Xero contact left
// blank for Dennis to fill. Until he does, the row matches no bill, so
// xero-bill-approved-to-wise-transfer ignores it; the point is that a new
// recipient is never forgotten in Wise while its vendor's bills quietly skip.
//
// The trigger is API by Zapier's "New Item From API" poller on Wise's recipient
// list (GET /v2/accounts), which dedupes on the recipient id. Polls are free and
// this code only touches Zapier Tables, so every run costs 0 tasks. Nothing here
// creates, edits or reads anything in Wise.
import { defineDurable } from "@zapier/zapier-durable";
import { createZapierSdk } from "@zapier/zapier-sdk";

const sdk = createZapierSdk();

/** "Wise Recipient Map": Xero Contact ID + Currency -> Wise Recipient ID.
 *  Shared with xero-bill-approved-to-wise-transfer. Reads and writes are free. */
const RECIPIENT_MAP_TABLE = "01M9KK2SXHW7TT2WR8QGG6QVQD";

/** Company Flow Pte. Ltd. business profile. */
const WISE_PROFILE_ID = 80913588;

/**
 * The newest recipient that existed when this Zap was written (Beaver Guild,
 * created 2026-12-12). Wise recipient ids only grow, so anything at or below
 * this id is old. It guards the first poll: should Zapier deliver the whole
 * existing list as "new" on enabling, the ~dozens of old, deliberately
 * unmapped recipients are not dumped into the map.
 */
const RECIPIENT_ID_FLOOR = 1676972980;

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

function flag(v: unknown): boolean | null {
  if (v === true || v === "true") return true;
  if (v === false || v === "false") return false;
  return null;
}

export interface Recipient {
  id: string;
  name: string;
  currency: string;
  country: string | null;
  type: string | null;
  summary: string | null;
}

/**
 * The recipient the trigger hands over. The trigger's response filter trims
 * each recipient to a few fields (`name` as a string, no bank details); Wise's
 * raw shape (`name.fullName`, `longAccountSummary`) is accepted too, in case
 * the filter is ever reset to `.content`.
 * { skip } for a recipient that should not be logged, { error } for a payload
 * that is not a recipient at all.
 */
export function parseRecipient(raw: unknown): { recipient: Recipient } | { skip: string } | { error: string } {
  const p = (raw ?? {}) as Record<string, any>;
  const id = firstString(p.id);
  if (!id || !/^\d+$/.test(id)) {
    return { error: `Unrecognised payload: no numeric recipient id. Keys: ${Object.keys(p).slice(0, 20).join(", ")}` };
  }
  const name = firstString(typeof p.name === "string" ? p.name : p.name?.fullName, p.accountHolderName) ?? "";
  const currency = (firstString(p.currency) ?? "").toUpperCase();
  const profile = firstString(p.profileId, p.profile);
  if (profile !== null && Number(profile) !== WISE_PROFILE_ID) return { skip: `recipient ${id} belongs to profile ${profile}` };
  if (flag(p.ownedByCustomer) === true) return { skip: `recipient ${id} (${name}) is one of our own accounts` };
  if (flag(p.active) === false) return { skip: `recipient ${id} (${name}) is inactive` };
  if (Number(id) <= RECIPIENT_ID_FLOOR) return { skip: `recipient ${id} (${name}) predates this Zap` };
  if (!/^[A-Z]{3}$/.test(currency)) return { error: `Recipient ${id} (${name}): currency "${currency || "missing"}" unusable` };
  return {
    recipient: {
      id,
      name,
      currency,
      country: firstString(p.country),
      type: firstString(p.type),
      summary: firstString(p.summary, p.longAccountSummary),
    },
  };
}

/** The Notes text that tells Dennis what the row still needs. */
export function rowNotes(r: Recipient, day: string): string {
  const what = [r.type, r.country, r.summary].filter(Boolean).join(", ");
  return (
    `New in Wise, logged ${day}${what ? ` (${what})` : ""}. ` +
    `Fill in Xero Contact ID and Name to pay this contact's ${r.currency} bills with it. ` +
    `If the bills come in another currency, set Currency to the bill currency and Pay Out Currency to ${r.currency}. ` +
    `Delete the row if this recipient isn't for bills.`
  );
}

export function isoDateFromEpochMs(ms: number): string {
  const days = Math.floor(ms / 86400000);
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  const y = yoe + era * 400 + (m <= 2 ? 1 : 0);
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

// --- Workflow ----------------------------------------------------------------
const workflow = defineDurable("wise-new-recipient-to-recipient-map", async (ctx, rawInput: unknown) => {
  const payload = normalizeInput(rawInput);
  if (isEmptyPing(payload)) {
    console.log("skipping: empty payload (manual test or ping)");
    return { skipped: "empty-payload" };
  }

  const parsed = parseRecipient(payload);
  if ("error" in parsed) throw new Error(parsed.error);
  if ("skip" in parsed) {
    console.log(`skipping: ${parsed.skip}`);
    return { skipped: parsed.skip };
  }
  const r = parsed.recipient;
  const label = `${r.id} (${r.name}, ${r.currency})`;

  // Already in the map (added by hand before the poll saw it)? Free.
  const existing = await ctx.step("find-map-rows", async () =>
    sdk.listTableRecords({
      table: RECIPIENT_MAP_TABLE,
      keyMode: "names",
      filters: [{ fieldKey: "Wise Recipient ID", operator: "exact", value: r.id }],
      pageSize: 5,
    }),
  );
  const rows = ((existing as any)?.data ?? []) as any[];
  if (rows.length > 0) {
    console.log(`skipping ${label}: already in the Wise Recipient Map (${rows.length} row(s))`);
    return { skipped: "already-mapped", wiseRecipientId: r.id };
  }

  const today = await ctx.step("today", async () => isoDateFromEpochMs(Date.now()));

  // Log it with the Xero side blank (free). A blank Xero Contact ID matches
  // no bill, so the transfer Zap ignores the row until Dennis fills it in.
  await ctx.step("create-map-row", async () =>
    sdk.createTableRecords({
      table: RECIPIENT_MAP_TABLE,
      keyMode: "names",
      records: [
        {
          data: {
            Currency: r.currency,
            "Wise Recipient ID": r.id,
            "Wise Recipient Name": r.name,
            Notes: rowNotes(r, today),
          },
        },
      ],
    }),
  );

  console.log(`logged new Wise recipient ${label} in the Wise Recipient Map; fill in its Xero contact`);
  return { outcome: "logged", wiseRecipientId: r.id, name: r.name, currency: r.currency };
});

export default workflow;
