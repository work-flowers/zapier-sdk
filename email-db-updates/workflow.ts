// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/email-db-updates
import { defineDurable } from "@zapier/zapier-durable";
import { createZapierSdk } from "@zapier/zapier-sdk";
import { z } from "zod";

const sdk = createZapierSdk();

// --- Bindings --------------------------------------------------------------
// Connection aliases are resolved at run/publish time via --connections.
const NOTION_APP_KEY = "NotionCLIAPI";
const NOTION_CONNECTION = "notion_wf"; // work.flowers workspace connection
const NOTION_API = "https://api.notion.com/v1";
const NOTION_VERSION = "2026-12-01";

// Mail blocks are not exposed by the public Notion API (they come back as
// `unsupported`), so the page is fetched through Notion MCP via the
// "MCP Client by Zapier" app — the same route the Worker this replaces used.
// When the API adds mail-block support, fetchMailPageText should switch to
// blocks.children and this dependency goes away.
const MCP_CLIENT_APP_KEY = "App222157CLIAPI";
const MCP_CONNECTION = "notion_mcp";
const MCP_FETCH_TOOL = "notion-fetch";

// AI by Zapier on Zapier's built-in credentials ("0" = Included in Plan).
// Tier = task cost: standard 1x / advanced 3x / premium 5x per run. Standard is
// Zapier's recommended tier for classification, which is exactly this workload
// (individual vs. service email address). Verified cases live in the README —
// re-run them before changing tier.
const AI_APP_KEY = "AICLIAPI";
const AI_MODEL = "standard/auto";
const AI_AUTHENTICATION = "0";

// Zapier Tables (free ops, no connection).
// Email -> Contact page id, kept in sync by contact-emails-to-zapier-table.
// One row per address, Primary AND Secondary, lowercased.
const CONTACT_EMAIL_TABLE = "01JYEPSEARXB2Z6BJRCMFGXBC2";
// Address blocklist: rows of { Pattern, Match Type: exact | substring }.
const BLOCKLIST_TABLE = "01KQY6RB1TJ9X7BAYBRRRKB35S";
// [Table] Internal User IDs: one row per internal person, keyed on Email, with
// their Notion User ID among the other systems' ids. Maintained by
// internal-user-ids-to-table-and-notion and gws-new-user-provisioning, so this
// Zap only reads it. Read on every run instead of a paid Notion users.list. A
// row with no Notion User ID is a known address that isn't a Notion user (e.g.
// agent@), so only an @work.flowers address with NO row falls back to
// users.list.
const USER_IDS_TABLE = "01JM3J9SG5X6S8GBSSC8AS28AT";
// Company IDs Table: one row per Notion Company, mirrored by
// notion-companies-to-zapier-table. Read here for `Domain` (the company's
// Website) -> `Notion Page ID`, to predict which Company a brand-new contact
// will be linked to without reading the contact back (see companyForNewContact).
const COMPANY_TABLE = "01JM8PH8YM93A482M8BFZ6WKW6";
// [Mirror] Contact Relations: one row per Contact, keyed on "Contact Page ID"
// (dashed), with its Related Company / Deals as comma-separated page ids. Kept
// current by notion-contact-relations-to-zapier-table from native Contacts
// triggers, which also fire when the relation is edited from the Company or
// Deal side. Read here instead of a paid Notion read of each linked contact; a
// contact with no row is read from Notion once and its row written.
const CONTACT_RELATIONS_TABLE = "01M9YK5J7ARTN1HHXAKAKQAWJ0";

// Notion data sources.
const CONTACTS_DS = "21991b07-11ac-81a6-a894-000be4a09a67";

// Contact -> Email relation inheritance. A native Emails DB automation used to
// set `Companies` when a contact was linked, but Notion DB automations don't
// reliably fire on API-driven property updates (same finding as the
// meeting-note worker's icon-sync), so the linking happens here explicitly:
// each linked contact's Related Company / Deals are merged onto the email.
const CONTACT_COMPANY_PROP = "Related Company";
const CONTACT_DEALS_PROP = "Deals";
const EMAIL_COMPANIES_PROP = "Companies";
const EMAIL_DEALS_PROP = "Deals";
const DEAL_STATUS_PROP = "Status";

/**
 * A deal is only inherited while it's OPEN. The closed statuses are enumerated
 * (rather than the open ones) so a future open-pipeline status is included
 * automatically; a deal whose Status can't be read counts as open, because a
 * long-lived contact's closed deals are the noise this filter exists to keep
 * off every new email.
 */
const CLOSED_DEAL_STATUSES = ["closed won", "closed lost", "declined"];

/** How long to let the link-contact-to-company Notion Worker set a brand-new
 *  contact's Related Company, and the mirror Zap copy it into the Contact
 *  Relations Table (its trigger lands ~20-45s after the edit), before reading
 *  the Table. Only used when the company can't be predicted from the Company
 *  IDs Table. Free while the durable is suspended. */
const ENRICHMENT_SETTLE_SECONDS = 120;

/**
 * Personal email providers, matched as substrings of the domain. A byte-for-
 * byte copy of PERSONAL_DOMAIN_TOKENS in the link-contact-to-company Notion
 * Worker (work-flowers/notion-workers), which links a new contact to a Company
 * by its email domain and skips these. Change both together: a token here that
 * the Worker lacks would leave a company the Worker links off the email.
 */
const PERSONAL_DOMAIN_TOKENS = [
  "gmail.com",
  "outlook.com",
  "yahoo.com",
  "hotmail",
  "icloud.com",
  "privaterelay.appleid.com",
];

const INTERNAL_DOMAIN = "@work.flowers";

/** New Contact pages created per run, at most (parity with the Worker and the
 *  original contact-resolution sub-Zap). */
const NEW_CONTACT_CAP = 10;

// The mail block is populated asynchronously after page creation; the Worker
// waited up to ~90s in 10s intervals, so: one fetch, then up to 8 wait+fetch
// rounds. Each MCP fetch is a billed action call, so the count is deliberate.
const POLL_WAIT_SECONDS = 10;
const MAX_FETCH_ATTEMPTS = 9;

// The Notion DB automation delivers `{ data: { id, properties... } }`; manual
// runs may deliver a bare `{ pageId }`. Accept anything, extract defensively.
const InputSchema = z.unknown();

// --- Pure helpers ----------------------------------------------------------
function normalizeInput(rawInput: unknown): unknown {
  // The trigger pipeline can deliver input double-encoded (a JSON string of a
  // JSON string), while run-durable delivers it single-encoded. Parse until we
  // reach a non-string, or stop on parse failure.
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

function firstString(...vals: unknown[]): string | null {
  for (const v of vals) {
    if (typeof v === "string" && v.trim() !== "") return v.trim();
    if (typeof v === "number") return String(v);
  }
  return null;
}

/** First item of a runAction result ({ data: [...] } or a bare array). */
function firstResult(res: any): any {
  if (res && Array.isArray(res.data)) return res.data[0] ?? null;
  if (Array.isArray(res)) return res[0] ?? null;
  return res ?? null;
}

function extractPageId(raw: unknown): string | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, any>;
  return (
    firstString(o.pageId, o.page_id, o.data?.id, o.source?.id, o.id) ?? null
  );
}

// --- Mail-block parsing (ported verbatim from the Worker's mailBlock.ts) ----

interface MailMetadata {
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  /** ISO timestamp when parseable, otherwise "". */
  timestamp: string;
  /** True when the timestamp came from the page's own Date Received property. */
  dateFromProperties: boolean;
  messageId: string;
  threadId: string;
  /** Contact page ids already related to the page (set natively by Notion). */
  existingContactIds: string[];
  /** Company / Deal page ids already related to the page, read off the same
   *  fetch so the inheritance pass needn't re-read the page (a paid call). */
  existingCompanyIds: string[];
  existingDealIds: string[];
  /**
   * Lowercased address -> display name, harvested from the From/To/Cc headers.
   * Only addresses the header actually named appear here.
   */
  displayNames: Record<string, string>;
  /** The latest message as plain text, capped — context for the AI name pass. */
  context: string;
}

const EMAIL_REGEX = /[\w.+-]+@[\w.-]+\.\w+/g;

/**
 * A named address in a mail-block header. The block renders headers as
 * `Display Name \<addr\>, Display Name \<addr\>` — Notion's enhanced markdown
 * escapes the angle brackets, hence the optional backslashes. A bare address
 * with no display name simply doesn't match: `extractEmails` stays the sole
 * authority on WHICH addresses are present, so a miss here costs a name and
 * never a recipient.
 */
const ADDRESS_WITH_NAME_REGEX =
  /(?:^|,)\s*(?:"([^"]*)"|([^",<]*?))\s*\\?<\s*([\w.+-]+@[\w.-]+\.\w+)\s*\\?>/g;

/** How much of the latest message the AI name pass gets to see. */
const CONTEXT_CHAR_CAP = 4000;

/**
 * Depth-first search of an arbitrary runAction result for the enhanced-
 * markdown page text (the string containing the <page>/<mail> markup).
 */
function findPageText(value: unknown, depth = 0): string | null {
  if (depth > 6 || value == null) return null;
  if (typeof value === "string") {
    if (value.includes("<mail>") || value.includes("<page ")) {
      // The MCP tool may return the full JSON envelope as a string. Descending
      // into the PARSED envelope restarts the depth budget: the string can sit
      // 5-6 levels deep in the runAction result, and carrying that depth in
      // used to exhaust the budget mid-envelope and fall back to the raw JSON
      // string — whose escaped \n/\t sequences then broke the header parse
      // (observed on the first live run). Each parse strips one encoding
      // layer, so this can't recurse unboundedly.
      try {
        const parsed = JSON.parse(value);
        return findPageText(parsed, 0) ?? value;
      } catch {
        return value;
      }
    }
    return null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findPageText(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof value === "object") {
    for (const item of Object.values(value)) {
      const found = findPageText(item, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function extractField(body: string, fieldName: string): string {
  // Headers sit at the start of the block or immediately after a <br>;
  // requiring that boundary avoids matching "Cc:"/"To:" fragments buried
  // inside quoted reply chains or signatures.
  const regex = new RegExp(
    "(?:^|<br>)\\s*" + fieldName + ":\\s*(.+?)\\s*(?:<br>|$)",
    "i",
  );
  const match = body.match(regex);
  return match ? match[1].trim() : "";
}

/**
 * Undo Notion enhanced-markdown escaping (`\_`, `\<`, `\*`, ...). Header
 * lines must go through this BEFORE any address regex: `\w` does not match a
 * backslash, so `faizal\_kamal@ntuc.org.sg` used to parse as
 * `_kamal@ntuc.org.sg`, miss the email Table, and mint a duplicate contact
 * (2026-11-19).
 */
function unescapeMarkdown(str: string): string {
  return str.replace(/\\([\\`*_{}\[\]()#+\-.!<>|~])/g, "$1");
}

function extractEmails(str: string): string[] {
  return (str.match(EMAIL_REGEX) || []).map((s) => s.toLowerCase());
}

/** Strip markdown escaping, wrapping quotes and runs of whitespace. */
function cleanDisplayName(raw: string): string {
  return raw
    .replace(/\\/g, "")
    .replace(/\s+/g, " ")
    .replace(/^["'\s]+|["'\s]+$/g, "")
    .trim();
}

/**
 * Whether a harvested display name is worth writing to a Contact.
 *
 * A WRONG name is more expensive than no name: it is what
 * enrich-contact-records matches on, so a bad one turns a clean miss into a
 * confident match on the wrong person. Hence the rejections — in particular a
 * name that merely echoes the mailbox (`support \<support@…\>`, `jsmith
 * \<jsmith@…\>`), which is what mail systems emit when they know no name.
 * That also rejects a genuine one-word name equal to its mailbox
 * (`Aman \<aman@…\>`); a lone first name is weak enrichment input anyway, so
 * the trade is worth it.
 */
function isUsableName(name: string, email: string): boolean {
  if (name.length < 2) return false;
  if (name.includes("@")) return false;
  if (!/\p{L}/u.test(name)) return false;
  const lower = name.toLowerCase();
  if (lower === email.toLowerCase()) return false;
  const at = email.indexOf("@");
  if (at > 0 && lower === email.slice(0, at).toLowerCase()) return false;
  return true;
}

/** Lowercased address -> usable display name, over one or more header lines. */
function parseDisplayNames(...headers: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const header of headers) {
    // A global regex carries lastIndex between uses; a fresh one per header
    // keeps this function free of that state.
    const re = new RegExp(ADDRESS_WITH_NAME_REGEX.source, "g");
    let m: RegExpExecArray | null;
    while ((m = re.exec(header)) !== null) {
      const email = m[3].toLowerCase();
      const name = cleanDisplayName(m[1] ?? m[2] ?? "");
      // First header wins: From is passed before To/Cc, and a sender's own
      // display name is the most reliable one on the message.
      if (!out[email] && isUsableName(name, email)) out[email] = name;
    }
  }
  return out;
}

/**
 * Split a full name into Notion's First/Last properties, using the same
 * convention as enrich-contact-records' title fallback: the first token is the
 * first name and everything after it is the last name.
 */
function splitName(full: string): { first: string; last: string } {
  // "Last, First" — a comma only survives address splitting inside a quoted
  // display name, so this form reaches us intact when a client emits it.
  const commaForm = full.match(/^([^,]+),\s*(.+)$/);
  if (commaForm) {
    return { first: commaForm[2].trim(), last: commaForm[1].trim() };
  }
  const parts = full.split(" ").filter(Boolean);
  return { first: parts[0] ?? "", last: parts.slice(1).join(" ") };
}

/**
 * Notion property inputs for a name. The title always gets the full name, so a
 * bad First/Last split still leaves the page correct to a human reader.
 */
function nameProps(full: string): Record<string, unknown> {
  const { first, last } = splitName(full);
  const props: Record<string, unknown> = {
    "properties|||Name|||title": full,
  };
  if (first) props["properties|||First Name|||rich_text"] = first;
  if (last) props["properties|||Last Name|||rich_text"] = last;
  return props;
}

function pageUrlToUuid(url: string): string | null {
  const m = url.match(/([0-9a-f]{32})\s*$/i);
  if (!m) return null;
  const h = m[1].toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * Parse email metadata out of the enhanced-markdown page text. Messages inside
 * <mail> are delimited by "---" separators (latest first); Gmail Thread ID and
 * Date Received come from the <properties> JSON outside the <mail> block.
 */
function parseMailMetadata(text: string): MailMetadata | null {
  const mailMatch = text.match(/<mail>([\s\S]*?)<\/mail>/);
  if (!mailMatch) return null;
  // Notion has rendered line breaks as both `<br>` and (since ~2026-10-20)
  // `<br />`. Normalise once here so the separator split, extractField and the
  // context unescape below only ever see `<br>`. Before this, a `<br />` block
  // parsed to all-empty fields and the run finished as a silent no-op.
  const mailBody = mailMatch[1].replace(/<br\s*\/?>/gi, "<br>");

  const messages = mailBody
    .split(/(?:<br>|\s)*-{3,}(?:<br>|\s)*/)
    .map((s) => s.trim())
    .filter(Boolean);
  const latest = messages[0] || mailBody;

  const fromRaw = unescapeMarkdown(extractField(latest, "From"));
  const toRaw = unescapeMarkdown(extractField(latest, "To"));
  const ccRaw = unescapeMarkdown(extractField(latest, "Cc"));
  const subject = extractField(latest, "Subject");
  const messageId = extractField(latest, "MessageId");

  let threadId = "";
  let dateRaw = "";
  let existingContactIds: string[] = [];
  let existingCompanyIds: string[] = [];
  let existingDealIds: string[] = [];
  const relationUrls = (value: unknown): string[] =>
    Array.isArray(value)
      ? value
          .map((url: unknown) => pageUrlToUuid(String(url)))
          .filter((id: string | null): id is string => Boolean(id))
      : [];
  const propsMatch = text.match(/<properties>\s*([\s\S]*?)\s*<\/properties>/);
  if (propsMatch) {
    try {
      const props = JSON.parse(propsMatch[1]);
      threadId = props["Gmail Thread ID"] || "";
      dateRaw = props["date:Date Received:start"] || "";
      existingContactIds = relationUrls(props["Contacts"]);
      existingCompanyIds = relationUrls(props[EMAIL_COMPANIES_PROP]);
      existingDealIds = relationUrls(props[EMAIL_DEALS_PROP]);
    } catch {
      // fall through to header-based date parsing
    }
  }
  const dateFromProperties = Boolean(dateRaw);
  if (!dateRaw) {
    dateRaw =
      extractField(latest, "Date") ||
      extractField(latest, "Sent") ||
      extractField(latest, "Timestamp");
  }

  let timestamp = "";
  if (dateRaw) {
    const parsed = new Date(dateRaw);
    if (!Number.isNaN(parsed.getTime())) timestamp = parsed.toISOString();
  }

  return {
    from: extractEmails(fromRaw)[0] ?? "",
    to: extractEmails(toRaw),
    cc: extractEmails(ccRaw),
    subject,
    timestamp,
    dateFromProperties,
    messageId,
    threadId,
    existingContactIds,
    existingCompanyIds,
    existingDealIds,
    displayNames: parseDisplayNames(fromRaw, toRaw, ccRaw),
    // The whole latest message (headers + Content), unescaped and capped: the
    // fallback name pass needs the body, because a Gmail plus-reply chip puts
    // the person's name there and not always in the header.
    context: unescapeMarkdown(latest.replace(/<br>/g, "\n")).slice(
      0,
      CONTEXT_CHAR_CAP,
    ),
  };
}

// --- Blocklist ---------------------------------------------------------------

interface Blocklist {
  exact: string[];
  substrings: string[];
}

function isBlockedOrInternal(email: string, blocklist: Blocklist): boolean {
  if (email.endsWith(INTERNAL_DOMAIN)) return true;
  if (blocklist.exact.includes(email)) return true;
  return blocklist.substrings.some((fragment) => email.includes(fragment));
}

/** Lowercased, deduped external addresses, minus blocklisted ones. */
function dedupeExternal(emails: string[], blocklist: Blocklist): string[] {
  return [
    ...new Set(
      emails
        .map((e) => e.toLowerCase())
        .filter((e) => !isBlockedOrInternal(e, blocklist)),
    ),
  ];
}

// --- AI classifier -----------------------------------------------------------

/**
 * PROMPT SOURCE OF TRUTH: ./contact-classifier-prompt.md
 *
 * The markdown file is the reviewable copy and this literal must match its
 * "## Prompt" section verbatim (repo rule 6). `node scripts/check-prompts.mjs`
 * from the repo root fails the moment the two drift apart.
 */
const CONTACT_CLASSIFIER_PROMPT = `You are an email triage assistant. The "Emails" input contains one or more email addresses, one per line. The "Email Context" input contains the message those addresses appeared on — its headers and its body text. For EACH email address in the Emails list, produce one output object. Preserve the original casing of the email in the Email output field.

First, classify whether the address belongs to a real individual person or a service/organisational account.

Classify as false (service/organisational) if the address contains prefixes such as:

Generic roles: info, contact, hello, support, help, admin, administrator
No-reply patterns: noreply, no-reply, donotreply, do-not-reply
Team/group aliases: team, staff, crew, group, all, everyone
Operational: billing, accounts, finance, legal, hr, careers, jobs, recruiting, sales, marketing, press, media, pr
Technical: webmaster, postmaster, hostmaster, abuse, security, devops, it
Automated: bot, automated, notification, alerts, mailer, daemon
Classify as true (individual) if the address:

Appears to contain a personal name (e.g. john.smith@, jsmith@, j.doe@)
Uses a name with numbers that suggest a person (e.g. sarah92@)
Does not match any of the service patterns above

When uncertain, default to false. Include rationale for your decision in your output in a separate field.

Second, find the person's name. Read the Email Context and return the full name of the human behind the address in the Name field, together with a Name Confidence of "high" or "low".

Return "high" only when the context names this person explicitly. For example: the address appears in a header or an inline mention as "Amandeep Gill <amandeep@oboxhr.com>"; or the body introduces them by name next to their address; or they sign off a message they sent with that name.
Return "low" when you are inferring the name from the shape of the address rather than from the context. Splitting a mailbox like john.smith@ into "John Smith" is always "low", however plausible it looks — an address is not evidence of its owner's name.
Return an empty Name with "low" when the context gives you nothing to go on.
Never return a company, team, product, or role as a Name. Never return a Name for an address you classified as a service account.
Only "high" confidence names are written to the CRM, and a wrong name there is worse than no name at all, so prefer "low" whenever you are not certain.`;

/** Structured output, one object per input email (isOutputArray: true).
 *  Descriptions are kept in step with the wording in the prompt markdown. */
const CLASSIFIER_OUTPUT_FIELDS = [
  {
    name: "Email",
    description:
      "The email address being classified, copied verbatim from the input.",
    type: "text",
    isRequired: true,
  },
  {
    name: "Is Individual",
    description:
      "Whether the email address belongs to a real individual person (true) or a service/organisational account (false).",
    type: "boolean",
    isRequired: true,
  },
  {
    name: "Rationale",
    description: "Brief reasoning for the classification.",
    type: "text",
    isRequired: true,
  },
  {
    name: "Name",
    description:
      "The full name of the human behind the address, taken from the email context. Empty when the context gives nothing to go on, and never a company, team, product or role.",
    type: "text",
    isRequired: true,
  },
  {
    name: "Name Confidence",
    description:
      "\"high\" when the context names this person explicitly, \"low\" when the name is merely inferred from the shape of the address or is absent. Only high-confidence names are written to the contact.",
    type: "text",
    isRequired: true,
  },
];

/** Rows of an isOutputArray completion ({ data: [{ result: { items } } ] }). */
function completionRows(res: any): any[] {
  const outer = Array.isArray(res?.data) ? res.data : res ? [res] : [];
  return outer.flatMap((entry: any) => {
    const result = entry?.result;
    if (Array.isArray(result?.items)) return result.items;
    if (Array.isArray(result)) return result;
    return [entry];
  });
}

/**
 * Lowercased address -> name, for the rows the classifier named with HIGH
 * confidence. A low-confidence name is discarded rather than written: it is
 * typically the mailbox re-spelled as a name, which is exactly the plausible-
 * but-unverified input that makes an enrichment lookup match the wrong person.
 */
function confidentNames(rows: any[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const row of rows) {
    const email = String(row?.Email ?? "").toLowerCase().trim();
    if (!email) continue;
    const confidence = String(row?.["Name Confidence"] ?? "")
      .toLowerCase()
      .trim();
    if (confidence !== "high") continue;
    const name = cleanDisplayName(String(row?.Name ?? ""));
    if (isUsableName(name, email)) out[email] = name;
  }
  return out;
}

/** Emails the classifier marked as belonging to a real individual. */
function individualEmails(rows: any[]): string[] {
  const out = new Set<string>();
  for (const row of rows) {
    const verdict = row?.["Is Individual"];
    if (verdict === true || String(verdict).toLowerCase() === "true") {
      const email = String(row?.Email ?? "").toLowerCase().trim();
      if (email) out.add(email);
    }
  }
  return [...out];
}

// --- Notion helpers ----------------------------------------------------------

/**
 * Create a Notion data source item, applying the data source's DEFAULT TEMPLATE
 * when one exists, so automation-created pages look like hand-made ones (repo
 * rule 5). `template_mode: "default"` THROWS on a data source with no default
 * template, so that one error is caught — inside the step, so a template miss
 * doesn't spin the durable's step-retry loop — and the create retried without
 * it. (Contacts has a default template: the blue user-circle icon.)
 */
async function createItemWithTemplate(
  ctx: any,
  stepPrefix: string,
  datasource: string,
  props: Record<string, unknown>,
): Promise<{ pageId: string | null; usedTemplate: boolean }> {
  const created = await ctx.step(`${stepPrefix}-create`, async () => {
    const inputs = { datasource, ...props };
    try {
      const res = await sdk.runAction({
        appKey: NOTION_APP_KEY,
        actionType: "write",
        actionKey: "create_database_item",
        connection: NOTION_CONNECTION,
        inputs: { ...inputs, template_mode: "default" },
      });
      return { res, usedTemplate: true };
    } catch (err) {
      const msg = String((err as Error)?.message ?? err);
      if (!/no default template/i.test(msg)) throw err;
      const res = await sdk.runAction({
        appKey: NOTION_APP_KEY,
        actionType: "write",
        actionKey: "create_database_item",
        connection: NOTION_CONNECTION,
        inputs,
      });
      return { res, usedTemplate: false };
    }
  });

  const pageId: string | null = firstResult(created?.res)?.id ?? null;
  return { pageId, usedTemplate: Boolean(created?.usedTemplate) };
}

async function notionGetPage(id: string): Promise<any> {
  const res = await sdk.fetch(`${NOTION_API}/pages/${id}`, {
    connection: NOTION_CONNECTION,
    headers: { "Notion-Version": NOTION_VERSION },
  });
  if (!res.ok) {
    throw new Error(`Notion get page ${id} failed: ${res.status} ${await res.text()}`);
  }
  return res.json();
}

async function notionPatchPage(
  id: string,
  properties: Record<string, any>,
  label: string,
): Promise<void> {
  const res = await sdk.fetch(`${NOTION_API}/pages/${id}`, {
    connection: NOTION_CONNECTION,
    method: "PATCH",
    headers: {
      "Notion-Version": NOTION_VERSION,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ properties }),
  });
  if (!res.ok) {
    throw new Error(`Notion pages.update (${label}) failed: ${res.status} ${await res.text()}`);
  }
}

interface Inheritance {
  /** Properties to write, empty when nothing new was found. */
  patch: Record<string, any>;
  companiesAdded: number;
  dealsAdded: number;
  companies: string[];
  deals: string[];
  /** Contacts whose relations came from a Notion read (no mirror row): 1 task each. */
  contactReads: number;
}

function dashedId(id: unknown): string {
  const hex = String(id ?? "").replace(/-/g, "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) return "";
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Page ids out of a mirror cell: "id1,id2" (or blank). */
export function idsFromCell(v: unknown): string[] {
  return String(v ?? "")
    .split(",")
    .map((x) => dashedId(x.trim()))
    .filter(Boolean);
}

/**
 * A contact's Related Company / Deals page ids. Free from the Contact
 * Relations mirror; when the contact has no row (not yet backfilled, or the
 * mirror missed its creation), one paid Notion read, and the row is written so
 * the next email reads it free. A Table error also falls back to the read.
 */
async function contactRelations(
  contactId: string,
): Promise<{ companies: string[]; deals: string[]; source: "table" | "notion" }> {
  const key = dashedId(contactId) || contactId;
  let hasRow = false;
  try {
    const res: any = await sdk.listTableRecords({
      table: CONTACT_RELATIONS_TABLE,
      keyMode: "names",
      filters: [{ fieldKey: "Contact Page ID", operator: "exact", value: key }],
      pageSize: 10,
    });
    const row = (res?.data ?? [])
      .slice()
      .sort((a: any, b: any) => (a.id < b.id ? -1 : 1))[0];
    if (row) {
      return {
        companies: idsFromCell(row.data?.["Company Page IDs"]),
        deals: idsFromCell(row.data?.["Deal Page IDs"]),
        source: "table",
      };
    }
  } catch (err) {
    console.log(`Contact Relations Table unreadable for ${key}: ${(err as Error)?.message ?? err}`);
    hasRow = true; // unknown: don't write a row we might duplicate
  }

  const contact = await notionGetPage(contactId);
  const rel = (prop: string): string[] =>
    [...new Set<string>(
      (contact?.properties?.[prop]?.relation ?? [])
        .map((r: any) => dashedId(r?.id))
        .filter(Boolean),
    )].sort();
  const companies = rel(CONTACT_COMPANY_PROP);
  const deals = rel(CONTACT_DEALS_PROP);
  if (!hasRow) {
    try {
      await sdk.createTableRecords({
        table: CONTACT_RELATIONS_TABLE,
        keyMode: "names",
        records: [{
          data: {
            "Contact Page ID": key,
            "Company Page IDs": companies.join(","),
            "Deal Page IDs": deals.join(","),
            "Notion Last Edited": String(contact?.last_edited_time ?? ""),
          },
        }],
      });
    } catch (err) {
      // Only costs the next email the same read.
      console.log(`Could not backfill Contact Relations row for ${key}: ${(err as Error)?.message ?? err}`);
    }
  }
  return { companies, deals, source: "notion" };
}

/**
 * Companies / open Deals the email should inherit from its linked contacts,
 * merged with what the email already has (never dropping a relation someone
 * set by hand). Each contact's relations come from the free Contact Relations
 * mirror (a Notion read only for a contact with no row); each candidate deal
 * is read for its Status (paid). The email's own current relations come from
 * the mail-block fetch, not a re-read. Pure reads apart from backfilling a
 * missing mirror row — the caller decides when and how to write `patch`.
 */
async function resolveInheritance(
  contactIds: string[],
  currentCompanies: string[],
  currentDeals: string[],
  extraCompanies: string[] = [],
): Promise<Inheritance> {
  const companies = new Set<string>(extraCompanies);
  const deals = new Set<string>();
  let contactReads = 0;
  for (const contactId of contactIds) {
    let rel: Awaited<ReturnType<typeof contactRelations>>;
    try {
      rel = await contactRelations(contactId);
    } catch (err) {
      // One unreadable contact shouldn't lose the rest's inheritance.
      console.log(
        `Could not read contact ${contactId}: ${(err as Error)?.message ?? err}`,
      );
      contactReads++;
      continue;
    }
    if (rel.source === "notion") contactReads++;
    for (const id of rel.companies) companies.add(id);
    for (const id of rel.deals) deals.add(id);
  }

  // The email's relations come back dashed from the mail-block fetch; compare
  // dashed so a mirror id never re-adds one already there.
  currentCompanies = currentCompanies.map((id) => dashedId(id) || id);
  currentDeals = currentDeals.map((id) => dashedId(id) || id);

  const mergedCompanies = [...new Set([...currentCompanies, ...companies])];
  const companiesAdded = mergedCompanies.length - new Set(currentCompanies).size;

  // Deals: only link candidates that are still open. A deal already on the
  // email stays regardless (merge, never drop).
  const dealCandidates = [...deals].filter((id) => !currentDeals.includes(id));
  const openDeals: string[] = [];
  for (const dealId of dealCandidates) {
    let deal: any;
    try {
      deal = await notionGetPage(dealId);
    } catch (err) {
      // Can't confirm it's open — count it as open per the bias above, but
      // say so in the logs.
      console.log(
        `Could not read deal ${dealId}; linking it unverified: ${(err as Error)?.message ?? err}`,
      );
      openDeals.push(dealId);
      continue;
    }
    const statusProp = deal?.properties?.[DEAL_STATUS_PROP];
    const statusName = String(
      statusProp?.status?.name ?? statusProp?.select?.name ?? "",
    ).toLowerCase();
    if (CLOSED_DEAL_STATUSES.includes(statusName)) continue;
    openDeals.push(dealId);
  }
  const mergedDeals = [...currentDeals, ...openDeals];
  const dealsAdded = openDeals.length;

  const patch: Record<string, any> = {};
  if (companiesAdded > 0) {
    patch[EMAIL_COMPANIES_PROP] = { relation: mergedCompanies.map((id) => ({ id })) };
  }
  if (dealsAdded > 0) {
    patch[EMAIL_DEALS_PROP] = { relation: mergedDeals.map((id) => ({ id })) };
  }
  console.log(
    `Inherited relations: +${companiesAdded} companies, +${dealsAdded} deals (from ${contactIds.length} contact(s), ${contactReads} read from Notion)`,
  );
  return {
    patch,
    companiesAdded,
    dealsAdded,
    companies: mergedCompanies,
    deals: mergedDeals,
    contactReads,
  };
}

interface InternalUserRow {
  email: string;
  /** "" when the person has no Notion account. */
  userId: string;
}

/** Every row of [Table] Internal User IDs (free reads). */
async function loadInternalUserRows(): Promise<InternalUserRow[]> {
  const out: InternalUserRow[] = [];
  let cursor: string | undefined = undefined;
  for (let page = 0; page < 10; page++) {
    const res: any = await sdk.listTableRecords({
      table: USER_IDS_TABLE,
      keyMode: "names",
      pageSize: 1000,
      ...(cursor ? { cursor } : {}),
    });
    for (const r of res?.data ?? []) {
      const email = firstString(r?.data?.["Email"])?.toLowerCase();
      if (!email) continue;
      out.push({ email, userId: firstString(r?.data?.["Notion User ID"]) ?? "" });
    }
    cursor = res?.nextCursor ?? undefined;
    if (!cursor) return out;
  }
  throw new Error(`[Table] Internal User IDs did not finish paginating (${out.length} rows read)`);
}

/** Lowercase email -> Notion user id, from Notion's users.list (paid, per page). */
async function listNotionPersonUsers(): Promise<Record<string, string>> {
  const map: Record<string, string> = {};
  let cursor: string | null = null;
  do {
    const query = new URLSearchParams({ page_size: "100" });
    if (cursor) query.set("start_cursor", cursor);
    const res = await sdk.fetch(`${NOTION_API}/users?${query.toString()}`, {
      connection: NOTION_CONNECTION,
      headers: { "Notion-Version": NOTION_VERSION },
    });
    if (!res.ok) {
      throw new Error(`Notion users.list failed: ${res.status} ${await res.text()}`);
    }
    const body: any = await res.json();
    for (const user of body.results ?? []) {
      if (user?.type === "person" && user.person?.email) {
        map[String(user.person.email).toLowerCase()] = user.id;
      }
    }
    cursor = body.has_more ? body.next_cursor : null;
  } while (cursor);
  return map;
}

/** Every company row of the Company IDs Table with a Domain (free reads). */
async function loadCompanyDomains(): Promise<CompanyDomainRow[]> {
  const out: CompanyDomainRow[] = [];
  let cursor: string | undefined = undefined;
  for (let page = 0; page < 10; page++) {
    const res: any = await sdk.listTableRecords({
      table: COMPANY_TABLE,
      keyMode: "names",
      pageSize: 1000,
      ...(cursor ? { cursor } : {}),
    });
    for (const r of res?.data ?? []) {
      // A link field: a plain string, or { link, text } depending on the API.
      const raw = r?.data?.["Domain"];
      const website = (
        typeof raw === "object" && raw !== null
          ? firstString((raw as any).link, (raw as any).text)
          : firstString(raw)
      )?.toLowerCase();
      const id = firstString(r?.data?.["Notion Page ID"]);
      if (website && id) out.push({ website, pageId: id });
    }
    cursor = res?.nextCursor ?? undefined;
    if (!cursor) return out;
  }
  throw new Error(`Company IDs Table did not finish paginating (${out.length} rows read)`);
}

interface CompanyDomainRow {
  /** The company's Website, lowercased, as the Table stores it. */
  website: string;
  pageId: string;
}

/** What a brand-new contact will contribute to the email's Companies. */
export type NewContactCompany =
  | { kind: "none" } // personal address: the Worker links nothing
  | { kind: "company"; pageId: string } // exactly one Company matches
  | { kind: "unknown" }; // no or several matches: read the contact later

/**
 * Predict the Company the link-contact-to-company Worker will link a new
 * contact to, mirroring its rule: take the address's domain, skip personal
 * providers, and pick the Company whose Website CONTAINS the domain, creating
 * one when none does. A single match in the Table is that Company. No match
 * means the Worker is about to create one, and several matches means it picks
 * whichever Notion returns first, so both are "unknown" and the caller falls
 * back to waiting and reading the contact. Pure, so it is unit-testable.
 */
export function companyForNewContact(
  email: string,
  companies: CompanyDomainRow[],
): NewContactCompany {
  const at = email.lastIndexOf("@");
  const domain = at < 0 ? "" : email.slice(at + 1).trim().toLowerCase();
  if (!domain) return { kind: "unknown" };
  if (PERSONAL_DOMAIN_TOKENS.some((t) => domain.includes(t))) return { kind: "none" };
  const ids = [
    ...new Set(companies.filter((c) => c.website.includes(domain)).map((c) => c.pageId)),
  ];
  return ids.length === 1 ? { kind: "company", pageId: ids[0] } : { kind: "unknown" };
}

// --- Workflow ----------------------------------------------------------------
// Notion DB automation on the Emails data source ("page added" -> webhook) ->
// poll for the page's mail block via Notion MCP -> parse the latest message's
// headers -> resolve Contacts (Zapier Table lookup, AI-classify unknowns,
// create individuals) and internal users -> patch the page.
//
// Replaces the notion-worker-email-db-updates Notion Worker. Differences from
// the Worker, on purpose:
//  - Contact lookup goes through the email -> page-id Zapier Table
//    (CONTACT_EMAIL_TABLE) instead of querying the Contacts data source
//    directly. Table reads are free; the table carries one row per address
//    (Primary AND Secondary, lowercased), kept in sync by
//    contact-emails-to-zapier-table — the same resolution path the Luma guest
//    workflows use.
//  - New Contact pages apply the Contacts default template (repo rule 5); the
//    Worker created bare pages.
//  - New contacts are indexed into the Table immediately, so back-to-back
//    emails from the same new sender can't race the sync durable into
//    creating a duplicate contact.
//  - The classifier runs on AI by Zapier standard/auto (repo convention)
//    instead of openai/gpt-5-mini.
const workflow = defineDurable<Record<string, unknown>, unknown>(
  "email-db-updates",
  async (ctx, rawInput) => {
    const pageId = extractPageId(InputSchema.parse(normalizeInput(rawInput)));
    if (!pageId) {
      console.log("skipping: no pageId in webhook payload (empty/test delivery)");
      return { skipped: true, reason: "no pageId in webhook payload" };
    }

    console.log(`Processing Email page ${pageId}`);

    // 1. Poll for the mail block (populated asynchronously after creation).
    // Each MCP fetch is a billed action call; the wait between rounds is free.
    let pageText: string | null = null;
    for (let attempt = 0; attempt < MAX_FETCH_ATTEMPTS; attempt++) {
      const text = await ctx.step(`fetch-mail-${attempt}`, async () => {
        const res = await sdk.runAction({
          appKey: MCP_CLIENT_APP_KEY,
          actionType: "write",
          actionKey: "call_tool_as_create",
          connection: MCP_CONNECTION,
          inputs: {
            _tool_name: MCP_FETCH_TOOL,
            _tool_error: true,
            _tool_parse: true,
            id: pageId,
            include_transcript: false,
            include_discussions: false,
          },
        });
        return findPageText(res);
      });
      if (text && /<mail>[\s\S]*?<\/mail>/.test(text)) {
        pageText = text;
        break;
      }
      if (attempt < MAX_FETCH_ATTEMPTS - 1) {
        await ctx.wait(`poll-${attempt}`, POLL_WAIT_SECONDS);
      }
    }
    if (!pageText) {
      console.log(`No mail block found on ${pageId}; skipping.`);
      return { skipped: true, reason: "no mail block", pageId };
    }

    // In a step because `new Date(dateRaw)` trips the determinism guard even
    // with an argument — the guard intercepts the Date constructor wholesale.
    const parsedText = pageText;
    const meta = await ctx.step("parse-mail", async () =>
      parseMailMetadata(parsedText),
    );
    // A mail block that yields neither a sender nor a message id is a real
    // email whose format we failed to understand (Notion changed its rendering
    // once already) — throw so it surfaces as a red run, never a silent skip.
    if (!meta || (!meta.from && !meta.messageId)) {
      throw new Error(
        `Mail block on ${pageId} parsed to no From and no MessageId — the mail-block format has likely changed.`,
      );
    }
    console.log(
      `Parsed mail: from=${meta.from} to=${meta.to.length} cc=${meta.cc.length} messageId=${meta.messageId}`,
    );

    const allEmails = [meta.from, ...meta.to, ...meta.cc].filter(Boolean);

    // 2. Internal users: lowercase email -> Notion user id, from [Table]
    // Internal User IDs (free). Notion's users.list (one paid call per page)
    // runs only when the email names an @work.flowers address with no row in
    // the Table, i.e. someone the user-ID Zaps haven't recorded yet. Nothing is
    // written back: the Table belongs to those Zaps.
    const internalRows = await ctx.step("load-internal-users", async () =>
      loadInternalUserRows(),
    );
    const knownInternal = new Set(internalRows.map((r) => r.email));
    const unknownInternal = [
      ...new Set(
        allEmails
          .map((e) => e.toLowerCase())
          .filter((e) => e.endsWith(INTERNAL_DOMAIN) && !knownInternal.has(e)),
      ),
    ];
    let internalMap: Record<string, string> = {};
    for (const row of internalRows) {
      if (row.userId) internalMap[row.email] = row.userId;
    }
    if (unknownInternal.length > 0) {
      console.log(
        `No [Table] Internal User IDs row for ${unknownInternal.join(", ")}: falling back to users.list (1 task). Add a row (Email only, for an alias) to stop paying for it.`,
      );
      const tableMap = internalMap;
      internalMap = await ctx.step("list-notion-users", async () => ({
        ...tableMap,
        ...(await listNotionPersonUsers()),
      }));
    }
    const internalUserIds = [
      ...new Set(
        allEmails
          .map((e) => internalMap[e.toLowerCase()])
          .filter((id): id is string => Boolean(id)),
      ),
    ];

    // 3. Blocklist (Zapier Table; free read).
    const blocklist: Blocklist = await ctx.step("load-blocklist", async () => {
      const exact: string[] = [];
      const substrings: string[] = [];
      const res = await sdk.listTableRecords({
        table: BLOCKLIST_TABLE,
        keyMode: "names",
        pageSize: 100,
      });
      for (const row of res?.data ?? []) {
        const pattern = firstString(row?.data?.["Pattern"]);
        const matchTypeRaw = row?.data?.["Match Type"];
        const matchType =
          typeof matchTypeRaw === "object"
            ? firstString((matchTypeRaw as any)?.value)
            : firstString(matchTypeRaw);
        if (!pattern || !matchType) continue;
        const normalised = pattern.toLowerCase();
        if (matchType === "exact") exact.push(normalised);
        else if (matchType === "substring") substrings.push(normalised);
      }
      console.log(
        `Loaded blocklist: ${exact.length} exact, ${substrings.length} substring`,
      );
      return { exact, substrings };
    });

    const externalEmails = dedupeExternal(allEmails, blocklist);

    // 4. Resolve known addresses via the email -> page-id Table (free reads;
    // covers Primary and Secondary emails — one row per known address).
    const contactHits: Record<string, string | null> = await ctx.step(
      "find-contacts-in-table",
      async () => {
        const hits: Record<string, string | null> = {};
        for (const email of externalEmails) {
          const res = await sdk.listTableRecords({
            table: CONTACT_EMAIL_TABLE,
            keyMode: "names",
            filters: [{ fieldKey: "Email", operator: "exact", value: email }],
            pageSize: 1,
          });
          hits[email] = firstString(res?.data?.[0]?.data?.["Page ID"]) ?? null;
        }
        return hits;
      },
    );

    const existingPageIds = [
      ...new Set(
        externalEmails
          .map((e) => contactHits[e])
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    const newEmails = externalEmails
      .filter((e) => !contactHits[e])
      .slice(0, NEW_CONTACT_CAP);

    // 5. Classify unknown addresses (individual vs. service) and create a
    // Contact page for each individual, indexed straight into the Table.
    const createdContacts: Array<{
      email: string;
      pageId: string;
      name: string;
      nameSource: "header" | "body" | "none";
    }> = [];
    let classifiedRows: any[] = [];
    if (newEmails.length > 0) {
      const completion = await ctx.step("classify-new-emails", async () =>
        sdk.runAction({
          appKey: AI_APP_KEY,
          actionType: "write",
          actionKey: "get_completion",
          inputs: {
            provider_id: "",
            authentication_id: AI_AUTHENTICATION,
            model_id: AI_MODEL,
            isOutputArray: true,
            instructions: CONTACT_CLASSIFIER_PROMPT,
            inputFields: {
              Emails: newEmails.join("\n"),
              // The message itself, so the same call can name the individuals
              // it classifies — no extra step, no extra task.
              "Email Context": meta.context,
            },
            outputFields: CLASSIFIER_OUTPUT_FIELDS,
          },
        }),
      );
      classifiedRows = completionRows(completion);
      const toCreate = newEmails.filter((e) =>
        individualEmails(classifiedRows).includes(e),
      );
      const bodyNames = confidentNames(classifiedRows);

      for (let i = 0; i < toCreate.length; i++) {
        const email = toCreate[i];
        // Name resolution, strongest evidence first: the display name the mail
        // header carried, then a name the classifier read out of the message
        // body with high confidence. Either one lets
        // enrich-contact-records reach its NinjaPear fallback, which is skipped
        // outright for a contact with no name (it resolves only on
        // employer_website + a name). A nameless contact therefore has one
        // enrichment source instead of two.
        const headerName = meta.displayNames[email] ?? "";
        const name = headerName || bodyNames[email] || "";
        const nameSource = headerName
          ? ("header" as const)
          : name
            ? ("body" as const)
            : ("none" as const);
        // Contacts HAS a default template (blue user-circle icon), so the
        // created page matches hand-made ones. Properties passed here override
        // the template's defaults, so the name lands on a templated page.
        // With no name, the title is the address: left empty, the template's
        // own title ("New Contact") shows through, and enrich-contact-records
        // takes that for a person's name — on 2026-09-28 it asked BetterContact
        // for "New Contact" at du.edu and wrote back a guessed
        // new.contact@du.edu. An address title is the convention enrichment
        // already reads as "no name".
        const created = await createItemWithTemplate(ctx, `contact-${i}`, CONTACTS_DS, {
          "properties|||Primary Email|||email": email,
          ...(name ? nameProps(name) : { "properties|||Name|||title": email }),
        });
        if (!created.pageId) {
          console.log(`Contact creation for ${email} returned no page id`);
          continue;
        }
        console.log(
          name
            ? `Created contact for ${email} as "${name}" (name from ${nameSource})`
            : `Created contact for ${email} with no name (header and body both silent)`,
        );
        createdContacts.push({ email, pageId: created.pageId, name, nameSource });

        // Index the new address immediately. contact-emails-to-zapier-table
        // will also index it off the Notion automation, but its upsert treats
        // "row -> this page" as a no-op — and waiting on its timing is what
        // would let back-to-back emails create duplicate contacts.
        // "Trigger Contact Creation" stays false: the contact already exists.
        const newPageId = created.pageId;
        await ctx.step(`index-contact-${i}`, async () => {
          try {
            await sdk.createTableRecords({
              table: CONTACT_EMAIL_TABLE,
              keyMode: "names",
              records: [
                {
                  data: {
                    Email: email,
                    "Page ID": newPageId,
                    Type: "Primary",
                    "Trigger Contact Creation": false,
                  },
                },
              ],
            });
            return { logged: "created" as const };
          } catch (err) {
            return {
              logged: "error" as const,
              error: String((err as Error)?.message ?? err),
            };
          }
        });
      }
    }

    // 6. Patch the Email page.
    const properties: Record<string, any> = {};
    if (meta.from) {
      properties["From"] = { email: meta.from };
    }
    if (meta.to.length > 0) {
      properties["To"] = { multi_select: meta.to.map((name) => ({ name })) };
    }
    if (meta.cc.length > 0) {
      properties["Cc"] = { multi_select: meta.cc.map((name) => ({ name })) };
    }
    // Notion sets Date Received itself on most pages; only fill it in when it
    // was missing and a date could be parsed from the mail headers.
    if (meta.timestamp && !meta.dateFromProperties) {
      properties["Date Received"] = { date: { start: meta.timestamp } };
    }
    if (meta.messageId) {
      properties["Gmail Message ID"] = {
        rich_text: [{ type: "text", text: { content: meta.messageId } }],
      };
    }
    const threadId = meta.threadId || meta.messageId;
    if (threadId) {
      properties["Gmail Thread ID"] = {
        rich_text: [{ type: "text", text: { content: threadId } }],
      };
    }

    // Merge with relations Notion may have set natively so we never drop them.
    const mergedContactIds = [
      ...new Set([
        ...meta.existingContactIds,
        ...existingPageIds,
        ...createdContacts.map((c) => c.pageId),
      ]),
    ];
    if (mergedContactIds.length > 0) {
      properties["Contacts"] = {
        relation: mergedContactIds.map((id) => ({ id })),
      };
    }

    if (internalUserIds.length > 0) {
      properties["Internal Recipients"] = {
        people: internalUserIds.map((id) => ({ id })),
      };
      // Deliberately overwritten with the internal recipients (parity with the
      // Worker and the original Zap) — this replaces any permission-group
      // default Notion put there.
      properties["Comment Access"] = {
        people: internalUserIds.map((id) => ({ id })),
      };
    }

    // 7. Inherit Companies / Deals from the linked contacts, replacing the
    // native "set Companies when a contact is linked" DB automation, which
    // does not fire on API-driven updates. The email's own current relations
    // come from the mail-block fetch above, so the page is never re-read.
    //
    // Existing contacts' relations come from the free Contact Relations
    // mirror and ride the same PATCH as everything else. A brand-new contact
    // has no Deals and no Related Company yet: the link-contact-to-company
    // Notion Worker links it to a Company by its email domain within seconds.
    // That rule is deterministic, so the Company is predicted from the free
    // Company IDs Table instead of waiting. Only a new contact whose Company
    // can't be predicted (a domain no Company has yet, or several matching)
    // still waits, is looked up again (in the mirror, free), and may get a
    // second write.
    let inherited: Inheritance | null = null;
    const createdIds = new Set(createdContacts.map((c) => c.pageId));
    const settledContactIds = mergedContactIds.filter((id) => !createdIds.has(id));
    const currentCompanies = meta.existingCompanyIds;
    const currentDeals = meta.existingDealIds;

    let predictedCompanies: string[] = [];
    let unresolvedNewIds: string[] = [];
    if (createdContacts.length > 0) {
      const createdEmails = createdContacts.map((c) => ({ email: c.email, pageId: c.pageId }));
      const prediction = await ctx.step("predict-new-contact-companies", async () => {
        // A Table error only costs the prediction: every new contact then
        // takes the wait-and-read path, as before this step existed.
        let rows: CompanyDomainRow[] = [];
        try {
          rows = await loadCompanyDomains();
        } catch (err) {
          console.log(`Company IDs Table unreadable, reading new contacts later: ${(err as Error)?.message ?? err}`);
          return { companies: [] as string[], unresolved: createdEmails.map((c) => c.pageId) };
        }
        const companies: string[] = [];
        const unresolved: string[] = [];
        for (const c of createdEmails) {
          const p = companyForNewContact(c.email, rows);
          console.log(`New contact ${c.email}: company ${p.kind === "company" ? p.pageId : p.kind}`);
          if (p.kind === "company") companies.push(p.pageId);
          else if (p.kind === "unknown") unresolved.push(c.pageId);
        }
        return { companies, unresolved };
      });
      predictedCompanies = prediction.companies;
      unresolvedNewIds = prediction.unresolved;
    }

    if (settledContactIds.length > 0 || predictedCompanies.length > 0) {
      inherited = await ctx.step("resolve-inheritance", async () =>
        resolveInheritance(settledContactIds, currentCompanies, currentDeals, predictedCompanies),
      );
      Object.assign(properties, inherited.patch);
    }

    if (Object.keys(properties).length > 0) {
      const finalProperties = { ...properties };
      await ctx.step("update-email-page", async () => {
        await notionPatchPage(pageId, finalProperties, "email");
        return { ok: true };
      });
    } else {
      console.log(`Nothing to update on ${pageId}.`);
    }

    console.log(
      `Updated ${pageId}: contacts=${mergedContactIds.length} (existing=${meta.existingContactIds.length}, resolved=${existingPageIds.length}, created=${createdContacts.length}), internal=${internalUserIds.length}`,
    );

    if (unresolvedNewIds.length > 0) {
      await ctx.wait("enrichment-settle", ENRICHMENT_SETTLE_SECONDS);
      const emailPageId = pageId;
      const laterIds = unresolvedNewIds;
      const companiesNow = inherited?.companies ?? currentCompanies;
      const dealsNow = inherited?.deals ?? currentDeals;
      // Reads and the conditional write live in ONE step so a retry re-reads
      // the contacts rather than writing relations computed from stale data.
      const later = await ctx.step("inherit-companies-deals", async () => {
        const result = await resolveInheritance(laterIds, companiesNow, dealsNow);
        if (Object.keys(result.patch).length > 0) {
          await notionPatchPage(emailPageId, result.patch, "companies/deals");
        }
        return result;
      });
      inherited = {
        ...later,
        companiesAdded: later.companiesAdded + (inherited?.companiesAdded ?? 0),
        dealsAdded: later.dealsAdded + (inherited?.dealsAdded ?? 0),
        contactReads: later.contactReads + (inherited?.contactReads ?? 0),
      };
    }

    return {
      pageId,
      from: meta.from,
      subject: meta.subject,
      messageId: meta.messageId,
      threadId,
      externalEmails,
      contactsExistingOnPage: meta.existingContactIds.length,
      contactsResolved: existingPageIds.length,
      contactsCreated: createdContacts,
      contactsTotal: mergedContactIds.length,
      internalRecipients: internalUserIds.length,
      newEmailsClassified: newEmails,
      companiesLinked: inherited?.companies.length ?? 0,
      companiesAdded: inherited?.companiesAdded ?? 0,
      dealsLinked: inherited?.deals.length ?? 0,
      dealsAdded: inherited?.dealsAdded ?? 0,
      contactReadsFromNotion: inherited?.contactReads ?? 0,
    };
  },
);

export default workflow;
