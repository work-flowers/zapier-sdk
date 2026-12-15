// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/wise-new-recipient-to-recipient-map
//
// New Wise recipient -> a row in the "Wise Recipient Map" Zapier Table, with the
// Wise side filled in (recipient id, name, currency) and the Xero contact left
// blank for Dennis to fill. Until he does, the row matches no bill, so
// xero-bill-approved-to-wise-transfer ignores it; the point is that a new
// recipient is never forgotten in Wise while its vendor's bills quietly skip.
//
// The trigger is API by Zapier's "New Item From API" poller on Wise's recipient
// list (GET /v2/accounts), which dedupes on the recipient id. Polls are free.
// For a genuinely new recipient, one Xero contact list (1 task) is read to
// pre-fill the Xero contact: an exact email match first, then the email's
// domain (company domains only). A match is a suggestion Dennis can correct;
// no match leaves the contact blank and posts a Slack alert to #finance with a
// link to the table (1 task). Nothing here creates, edits or reads
// anything in Wise beyond the trigger's list call, and nothing writes to Xero.
import { defineDurable } from "@zapier/zapier-durable";
import { createZapierSdk } from "@zapier/zapier-sdk";

const sdk = createZapierSdk();

/** "Wise Recipient Map": Xero Contact ID + Currency -> Wise Recipient ID.
 *  Shared with xero-bill-approved-to-wise-transfer. Reads and writes are free. */
const RECIPIENT_MAP_TABLE = "01M9KK2SXHW7TT2WR8QGG6QVQD";

/** Company Flow Pte. Ltd. business profile. */
const WISE_PROFILE_ID = 80913588;

/** Xero work.flowers, read-only here: one GET /Contacts per new recipient. */
const XERO_CONNECTION = "xero_wf";
const XERO_ORGANIZATION = "62699a8c-3351-40e8-9265-bdca5e037b03";
const XERO_API = "https://api.xero.com/api.xro/2.0";

/** Slack @dennis (Work.Flowers); #finance is private. */
const SLACK_CONNECTION = "slack_wf";
const SLACK_FINANCE_CHANNEL = "C08GRA41E1J";
const RECIPIENT_MAP_URL = `https://tables.zapier.com/app/tables/t/${RECIPIENT_MAP_TABLE}`;

/** Domains that say nothing about which company a person works for, so a
 *  domain match on them is never made (an exact email match still is).
 *  work.flowers is ours: every staff contact shares it. */
const NON_COMPANY_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "yahoo.com", "yahoo.com.sg", "ymail.com", "hotmail.com", "hotmail.sg",
  "outlook.com", "live.com", "msn.com", "icloud.com", "me.com", "mac.com", "aol.com", "proton.me",
  "protonmail.com", "pm.me", "gmx.com", "mail.com", "qq.com", "163.com", "singnet.com.sg", "work.flowers",
]);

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
  email: string | null;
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
      email: normalizeEmail(p.email),
    },
  };
}

export function normalizeEmail(v: unknown): string | null {
  const s = firstString(v)?.toLowerCase() ?? null;
  return s && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s) ? s : null;
}

export function emailDomain(email: string | null): string | null {
  return email ? email.slice(email.lastIndexOf("@") + 1) : null;
}

export interface XeroContact {
  contactId: string;
  name: string;
  email: string | null;
}

/** Contacts out of a raw GET /Contacts body, archived ones left out. */
export function parseXeroContacts(body: unknown): XeroContact[] {
  const rows = (body as any)?.Contacts;
  if (!Array.isArray(rows)) return [];
  const out: XeroContact[] = [];
  for (const row of rows) {
    const contactId = firstString(row?.ContactID);
    const name = firstString(row?.Name);
    if (!contactId || !name || firstString(row?.ContactStatus) === "ARCHIVED") continue;
    out.push({ contactId, name, email: normalizeEmail(row?.EmailAddress) });
  }
  return out;
}

export type ContactMatch =
  | { contact: XeroContact; by: "email" | "domain" }
  | { contact: null; reason: string };

/**
 * Which Xero contact this recipient probably pays: the one contact with the
 * same email, else the one contact whose email has the same company domain.
 * Two or more candidates at either stage is no match, never a guess.
 */
export function matchContact(email: string | null, contacts: XeroContact[]): ContactMatch {
  if (!email) return { contact: null, reason: "the Wise recipient has no email" };
  const exact = contacts.filter((c) => c.email === email);
  if (exact.length === 1) return { contact: exact[0], by: "email" };
  if (exact.length > 1) return { contact: null, reason: `${exact.length} Xero contacts have ${email}: ${exact.map((c) => c.name).join(", ")}` };
  const domain = emailDomain(email) as string;
  if (NON_COMPANY_DOMAINS.has(domain)) return { contact: null, reason: `no Xero contact has ${email}, and ${domain} isn't a company domain` };
  const same = contacts.filter((c) => emailDomain(c.email) === domain);
  if (same.length === 1) return { contact: same[0], by: "domain" };
  if (same.length > 1) return { contact: null, reason: `${same.length} Xero contacts use @${domain}: ${same.map((c) => c.name).join(", ")}` };
  return { contact: null, reason: `no Xero contact has ${email} or an @${domain} email` };
}

/** The Notes text: what was logged, how the contact was matched, what's left to do. */
export function rowNotes(r: Recipient, day: string, match: ContactMatch): string {
  const what = [r.type, r.country, r.summary].filter(Boolean).join(", ");
  const head = `New in Wise, logged ${day}${what ? ` (${what})` : ""}. `;
  const currency =
    `If the bills come in another currency, set Currency to the bill currency and Pay Out Currency to ${r.currency}. ` +
    `Delete the row if this recipient isn't for bills.`;
  if (match.contact) {
    const how = match.by === "email" ? `same email (${r.email})` : `same email domain (${match.contact.email})`;
    return head + `Xero contact filled in by ${how}: check it before relying on it. ` + currency;
  }
  return (
    head +
    `Xero contact not matched (${match.reason}). Fill in Xero Contact ID and Name to pay this contact's ${r.currency} bills with it. ` +
    currency
  );
}

/** The #finance alert for a recipient whose Xero contact couldn't be matched. */
export function slackAlertText(r: Recipient, reason: string): string {
  const what = [r.currency, r.summary].filter(Boolean).join(", ");
  return (
    `:bank: New Wise recipient *${r.name || r.id}* (${what}) has no Xero contact in the <${RECIPIENT_MAP_URL}|Wise Recipient Map>: ${reason}.\n` +
    `Fill in its Xero Contact ID (and Name) so approved ${r.currency} bills are paid with it, or delete the row if it isn't for bills.`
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

  // Suggest the Xero contact (1 task): one summary list of every contact,
  // matched here on exact email, then company domain. A failed read is not
  // fatal: the row is still logged, with the contact blank.
  let match: ContactMatch = { contact: null, reason: "the Wise recipient has no email" };
  if (r.email) {
    const contacts = await ctx.step("list-xero-contacts", async () => {
      try {
        const res: any = await sdk.runAction({
          appKey: "XeroCLIAPI",
          actionType: "write",
          actionKey: "_zap_raw_request",
          connection: XERO_CONNECTION,
          inputs: {
            method: "GET",
            url: `${XERO_API}/Contacts`,
            fail_on_errors: true,
            headers: { "Xero-Tenant-Id": XERO_ORGANIZATION, Accept: "application/json" },
            querystring: { summaryOnly: "true", pageSize: "1000" },
          },
        });
        const first = Array.isArray(res?.data) ? res.data[0] : Array.isArray(res) ? res[0] : res;
        const list = parseXeroContacts(JSON.parse(first?.response?.body ?? "{}"));
        return list.length > 0 ? list : null;
      } catch (e) {
        console.log(`WARNING: Xero contact list failed (${(e as Error).message}); logging with the contact blank`);
        return null;
      }
    });
    match = contacts ? matchContact(r.email, contacts) : { contact: null, reason: "the Xero contact list couldn't be read" };
  }
  console.log(match.contact ? `matched Xero contact ${match.contact.name} by ${match.by}` : `no Xero contact: ${match.reason}`);

  // Log it (free). With no match the Xero side stays blank, and a blank Xero
  // Contact ID matches no bill, so the transfer Zap ignores the row until
  // Dennis fills it in.
  await ctx.step("create-map-row", async () =>
    sdk.createTableRecords({
      table: RECIPIENT_MAP_TABLE,
      keyMode: "names",
      records: [
        {
          data: {
            ...(match.contact ? { "Xero Contact ID": match.contact.contactId, "Xero Contact Name": match.contact.name } : {}),
            Currency: r.currency,
            "Wise Recipient ID": r.id,
            "Wise Recipient Name": r.name,
            Notes: rowNotes(r, today, match),
          },
        },
      ],
    }),
  );

  // No match: tell #finance (1 task). A failed post is logged, not thrown:
  // the row is written and its Notes say the same thing.
  let alerted = false;
  if (!match.contact) {
    const reason = match.reason;
    alerted = await ctx.step("slack-no-match-alert", async () => {
      try {
        await sdk.runAction({
          appKey: "SlackCLIAPI",
          actionType: "write",
          actionKey: "private_channel_message",
          connection: SLACK_CONNECTION,
          inputs: {
            channel: SLACK_FINANCE_CHANNEL,
            text: slackAlertText(r, reason),
            as_bot: "yes",
            add_app_to_channel: "yes",
            add_edit_link: "no",
            unfurl: "no",
            link_names: "no",
            reply_broadcast: "no",
          },
        });
        return true;
      } catch (e) {
        console.log(`WARNING: Slack alert failed (${(e as Error).message}); the map row stands`);
        return false;
      }
    });
  }

  console.log(`logged new Wise recipient ${label} in the Wise Recipient Map`);
  return {
    outcome: "logged",
    wiseRecipientId: r.id,
    name: r.name,
    currency: r.currency,
    xeroContactId: match.contact?.contactId ?? null,
    xeroContactName: match.contact?.name ?? null,
    matchedBy: match.contact ? match.by : null,
    slackAlert: alerted,
  };
});

export default workflow;
