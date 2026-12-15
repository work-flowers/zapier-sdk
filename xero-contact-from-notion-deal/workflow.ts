// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/xero-contact-from-notion-deal
import { defineDurable, type DurableContext } from "@zapier/zapier-durable";
import { createZapierSdk } from "@zapier/zapier-sdk";
import { z } from "zod";

const sdk = createZapierSdk();

// --- Bindings ----------------------------------------------------------------
// Connection aliases are resolved at run/publish time via --connections.
const NOTION_CONNECTION = "notion_wf"; // work.flowers workspace connection
const NOTION_API = "https://api.notion.com/v1";
const NOTION_VERSION = "2026-12-01";

const XERO_APP_KEY = "XeroCLIAPI";
const XERO_CONNECTION = "xero_wf";

/** Xero organisation ("tenant") — work.flowers. */
const XERO_ORGANIZATION = "62699a8c-3351-40e8-9265-bdca5e037b03";

// --- Notion data sources ------------------------------------------------------
const COMPANIES_DS = "21991b07-11ac-80b0-b787-000b3d3995f6";
const DEALS_DS = "21a91b07-11ac-808d-9657-000b1390d20b";

// --- Zapier Table ------------------------------------------------------------
// [Table] Company IDs: one row per company, mirrored from Notion by
// notion-companies-to-zapier-table. Reads are free.
const COMPANY_IDS_TABLE = "01JM8PH8YM93A482M8BFZ6WKW6";
const TABLE_KEY_FIELD = "Notion Page ID";
const TABLE_XERO_ID_FIELD = "Xero Contact ID";

// --- Notion property names ----------------------------------------------------
const COMPANY_TITLE_PROP = "Company Name";
const COMPANY_DEALS_PROP = "Deals";
const COMPANY_BILLING_PROP = "Primary Billing Contact";
const COMPANY_XERO_ID_PROP = "Xero Contact ID";
const COMPANY_UID_PROP = "ID";

const DEAL_TITLE_PROP = "Deal Name";
const DEAL_COMPANY_PROP = "Company";
const DEAL_CONTACT_PROP = "Contact";
const DEAL_STATUS_PROP = "Status";

/** A deal only gets a Xero contact once it is this far along (Dennis,
 *  2026-12-15): a contact is needed to invoice, and creating one for every
 *  lead spent tasks on companies that never become clients. The Companies
 *  button is the manual override and is not gated. */
const XERO_STATUSES = new Set(["In signing", "Closed Won"]);

/** The Companies database automation that posted every company to this Zap
 *  whenever it gained a deal (every run 2026-10-16..2026-12-15), so each new
 *  lead got a Xero contact. Replaced by the gated native Deals triggers; its
 *  payloads skip for free until it is switched off in Notion. */
const RETIRED_COMPANIES_AUTOMATION = "31491b07-11ac-804f-926b-004d7c14bf93";

const CONTACT_FIRST_PROP = "First Name";
const CONTACT_LAST_PROP = "Last Name";
const CONTACT_EMAIL_PROP = "Primary Email";

const InputSchema = z.unknown();

/** `defineDurable`'s input generic is constrained to an object type, so the
 *  loose runtime shapes (a bare page-id string, a double-encoded body) are
 *  handled by `normalizeInput` / `extractPageId` rather than by the type. */
type Input = Record<string, unknown>;

// --- Types --------------------------------------------------------------------

/** One person as Xero wants them. */
type Person = {
  pageId: string;
  firstName: string;
  lastName: string;
  email: string;
};

type CompanySnapshot = {
  pageId: string;
  name: string;
  accountNumber: string;
  xeroContactId: string;
  billingContactId: string | null;
  dealIds: string[];
};

type DealSnapshot = {
  pageId: string;
  name: string;
  status: string;
  companyId: string | null;
  contactId: string | null;
};

type Outcome = Record<string, unknown>;

// --- Helpers ------------------------------------------------------------------

function normalizeInput(rawInput: unknown): unknown {
  // The trigger pipeline may deliver the body double-encoded; run-durable
  // delivers it single. Unwrap up to four times, and only when the string
  // actually looks like JSON.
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

function firstString(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** Notion page ids reach us in dashed and undashed spellings depending on the
 *  source (webhook payload vs REST response). Compare and store dashed. */
function dashUuid(id: string): string {
  const hex = id.replace(/-/g, "").toLowerCase();
  if (hex.length !== 32) return id.trim();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function sameNotionId(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  return dashUuid(a) === dashUuid(b);
}

function plainText(rich: unknown): string {
  if (!Array.isArray(rich)) return "";
  return rich
    .map((r: any) => firstString(r?.plain_text) || firstString(r?.text?.content))
    .join("")
    .trim();
}

/** A relation's page ids, as the REST API gives it (`{relation: [{id}]}`) or
 *  as a native Notion trigger item flattens it (an array of id strings). */
function relationIds(prop: unknown): string[] {
  const rel = Array.isArray(prop) ? prop : (prop as any)?.relation;
  if (!Array.isArray(rel)) return [];
  return rel
    .map((r: any) => (typeof r === "string" ? r : firstString(r?.id)))
    .filter((id) => id.length > 0)
    .map(dashUuid);
}

/** Title as REST gives it or as a native item flattens it (a string). */
function titleText(prop: unknown): string {
  if (typeof prop === "string") return prop.trim();
  return plainText((prop as any)?.title);
}

/** Status as REST gives it or as a native item flattens it ("Closed Won"). */
function statusName(prop: unknown): string {
  if (typeof prop === "string") return prop;
  return firstString((prop as any)?.status?.name ?? (prop as any)?.name);
}

/** The automation a Notion webhook came from, when the payload says. */
function sourceAutomationId(raw: unknown): string {
  if (!raw || typeof raw !== "object") return "";
  return dashUuid(firstString((raw as Record<string, any>).source?.automation_id));
}

/**
 * Pull the Notion page id out of whatever the trigger delivered.
 *
 * Notion database automations post `{ data: { id, properties, ... } }`; a
 * button property posts the same shape. `run-durable` / `trigger-workflow`
 * take a bare id or `{ pageId }` so a run can be replayed by hand.
 */
function extractPageId(raw: unknown): string {
  if (!raw) throw new Error("No input provided to workflow.");
  if (typeof raw === "string") return dashUuid(raw.trim());
  const o = raw as Record<string, any>;
  const candidate =
    o.pageId ||
    o.page_id ||
    (o.data && (o.data.id || o.data.page_id)) ||
    o.id ||
    (o.page && o.page.id) ||
    o["data.id"];
  const id = firstString(candidate).trim();
  if (!id) {
    throw new Error(`Could not find a Notion page id in the payload: ${JSON.stringify(raw).slice(0, 400)}`);
  }
  return dashUuid(id);
}

/**
 * True when the payload carries no event at all — an empty POST or a bare GET
 * of the catch URL.
 *
 * A catch hook is a public URL: pasting it into a browser, curling it, or
 * hitting "test" while wiring up the Notion side all deliver a body like
 * `{"querystring":{}}`. Those are pings, not events, and failing the run on
 * them means a Zapier error alert every time someone touches the URL — which
 * is exactly what happened on 2026-08-02 during cutover.
 *
 * A payload that DOES carry content but no page id is a different thing: a
 * real event we failed to understand. That still throws, loudly.
 */
function isEmptyPing(raw: unknown): boolean {
  if (raw === null || raw === undefined) return true;
  if (typeof raw === "string") {
    const s = raw.trim();
    if (s === "") return true;
    if (s[0] !== "{" && s[0] !== "[") return false;
    try {
      return isEmptyPing(JSON.parse(s));
    } catch {
      return false;
    }
  }
  if (Array.isArray(raw)) return raw.every(isEmptyPing);
  if (typeof raw === "object") return Object.values(raw as Record<string, unknown>).every(isEmptyPing);
  return false;
}

function previewOnlyFlag(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const o = raw as Record<string, any>;
  return o.previewOnly === true || o.previewOnly === "true";
}

/** Data source a page belongs to, when the API says so. Empty when it doesn't. */
function parentDataSource(page: any): string {
  const parent = page?.parent ?? {};
  return dashUuid(firstString(parent.data_source_id) || firstString(parent.database_id));
}

/**
 * The Notion page the payload carries, when it is complete enough to work from
 * without a read; null otherwise.
 *
 * Complete means: it is the page whose id we extracted, it has a parent data
 * source we recognise, every property this workflow reads for that page type
 * is present, and no relation we use is truncated (`has_more`). `Xero Contact
 * ID` is deliberately not required: it is never in the payload, and the guard
 * reads it elsewhere.
 */
function payloadPage(payload: unknown, pageId: string): any | null {
  if (!payload || typeof payload !== "object") return null;
  // A native Notion trigger delivers the page itself at the top level, with
  // flattened properties; a database automation or button wraps it in `data`.
  const o = payload as Record<string, any>;
  const page = o.object === "page" && !o.data ? o : o.data;
  if (!page || typeof page !== "object" || !page.properties || typeof page.properties !== "object") return null;
  if (!sameNotionId(firstString(page.id), pageId)) return null;
  const ds = parentDataSource(page);
  const required =
    ds === COMPANIES_DS
      ? [COMPANY_TITLE_PROP, COMPANY_UID_PROP, COMPANY_DEALS_PROP, COMPANY_BILLING_PROP]
      : ds === DEALS_DS
        ? [DEAL_TITLE_PROP, DEAL_STATUS_PROP, DEAL_COMPANY_PROP, DEAL_CONTACT_PROP]
        : null;
  if (!required) return null;
  for (const name of required) {
    const prop = page.properties[name];
    // Flattened native values may be strings or arrays; REST ones are objects.
    if (prop === undefined || prop === null) return null;
    if (typeof prop === "object" && prop.type === "relation" && prop.has_more === true) return null;
  }
  return page;
}

function readCompany(page: any): CompanySnapshot {
  const props = page?.properties ?? {};
  const uid = props[COMPANY_UID_PROP]?.unique_id;
  const accountNumber =
    uid?.number != null ? `${firstString(uid.prefix) ? `${uid.prefix}-` : ""}${uid.number}` : "";
  const billing = relationIds(props[COMPANY_BILLING_PROP]);
  return {
    pageId: dashUuid(firstString(page?.id)),
    name: plainText(props[COMPANY_TITLE_PROP]?.title),
    accountNumber,
    xeroContactId: plainText(props[COMPANY_XERO_ID_PROP]?.rich_text),
    billingContactId: billing[0] ?? null,
    dealIds: relationIds(props[COMPANY_DEALS_PROP]),
  };
}

function readDeal(page: any): DealSnapshot {
  const props = page?.properties ?? {};
  const company = relationIds(props[DEAL_COMPANY_PROP]);
  const contact = relationIds(props[DEAL_CONTACT_PROP]);
  return {
    pageId: dashUuid(firstString(page?.id)),
    name: titleText(props[DEAL_TITLE_PROP]),
    status: statusName(props[DEAL_STATUS_PROP]),
    companyId: company[0] ?? null,
    contactId: contact[0] ?? null,
  };
}

function readPerson(page: any): Person {
  const props = page?.properties ?? {};
  return {
    pageId: dashUuid(firstString(page?.id)),
    firstName: plainText(props[CONTACT_FIRST_PROP]?.rich_text),
    lastName: plainText(props[CONTACT_LAST_PROP]?.rich_text),
    email: firstString(props[CONTACT_EMAIL_PROP]?.email).trim(),
  };
}

/**
 * Xero requires a contact person to carry at least one of first name, last
 * name or email — a person with none of the three is not worth sending.
 */
function hasIdentity(p: Person | null): p is Person {
  if (!p) return false;
  return Boolean(p.firstName || p.lastName || p.email);
}

/**
 * Dig a Xero contact id out of the action result.
 *
 * The `contact` action flattens Xero's `Contacts[0]` into its output row, but
 * the exact spelling of the id key is not contractual, so try the plausible
 * ones rather than trusting one. Returning "" simply means the write-back is
 * skipped — the contact itself is already created either way.
 */
function extractXeroContactId(result: unknown): string {
  const rows = (result as any)?.data;
  const row = Array.isArray(rows) ? rows[0] : rows;
  if (!row || typeof row !== "object") return "";
  const direct =
    firstString(row.ContactID) ||
    firstString(row.contactID) ||
    firstString(row.contact_id) ||
    firstString(row.contactId) ||
    firstString(row.id);
  if (direct) return direct;
  const nested = Array.isArray(row.Contacts) ? row.Contacts[0] : null;
  return nested ? firstString(nested.ContactID) : "";
}

// --- Workflow -----------------------------------------------------------------

const workflow = defineDurable<Input, unknown>(
  "xero-contact-from-notion-deal",
  async (ctx: DurableContext, rawInput: Input) => {
    const payload = normalizeInput(InputSchema.parse(rawInput));

    // Someone pinged the catch URL rather than sending an event. Nothing to do,
    // and nothing worth alerting on.
    if (isEmptyPing(payload)) {
      console.log("empty payload — treating as a ping of the catch URL, not an event");
      return { skipped: "empty-payload" } satisfies Outcome;
    }

    const triggerPageId = extractPageId(payload);
    const previewOnly = previewOnlyFlag(payload);

    // The retired Companies automation fired on every company that gained a
    // deal, leads included. Deals now arrive through the gated native
    // triggers, so its payloads are dropped here, free, until it is turned
    // off in Notion. The Create Xero Contact button is a different sender.
    if (sourceAutomationId(payload) === RETIRED_COMPANIES_AUTOMATION) {
      console.log(`skipping ${triggerPageId}: sent by the retired Companies automation`);
      return { skipped: "retired-companies-automation", triggerPageId } satisfies Outcome;
    }

    // 1. Use the page the payload carries when it is complete enough; read it
    //    from Notion (1 task) only when it isn't. A Notion button or database
    //    automation posts the full page object in API shape under `data`, so
    //    the extra read used to cost a task on every run for nothing. Two
    //    things the payload can't be trusted for are handled further down:
    //    `Xero Contact ID` (property-level permissions keep it out of the
    //    payload, so the guard reads the mirror Table) and anything missing
    //    or truncated (`payloadPage` returns null and we read the page).
    //    A replay by hand (`{ pageId }` or a bare id) has no page, so it reads.
    const fromPayload = payloadPage(payload, triggerPageId);
    const triggerPage =
      fromPayload ??
      (await ctx.step("fetch-trigger-page", async () => {
        const res = await sdk.fetch(`${NOTION_API}/pages/${triggerPageId}`, {
          connection: NOTION_CONNECTION,
          headers: { "Notion-Version": NOTION_VERSION },
        });
        if (!res.ok) {
          throw new Error(`Notion get page ${triggerPageId} failed (${res.status}): ${await res.text()}`);
        }
        return res.json();
      }));
    const triggerSource = fromPayload ? "payload" : "notion";

    if ((triggerPage as any)?.archived || (triggerPage as any)?.in_trash || (triggerPage as any)?.is_archived) {
      return { skipped: "trigger-page-archived", triggerPageId } satisfies Outcome;
    }

    // 2. The trigger fires from two places with two different page types: the
    //    Companies "Create Xero Contact" button sends a Company, and the native
    //    Deals triggers (or a hand replay of a deal) send a Deal. Work out which arrived, then resolve
    //    the pair. Parent data source is the reliable signal; the property
    //    shape is the fallback when the API omits it.
    const parentDs = parentDataSource(triggerPage);
    const triggerProps = (triggerPage as any)?.properties ?? {};
    const isDeal =
      parentDs === DEALS_DS ||
      (parentDs !== COMPANIES_DS && DEAL_COMPANY_PROP in triggerProps && DEAL_TITLE_PROP in triggerProps);
    const isCompany =
      parentDs === COMPANIES_DS ||
      (parentDs !== DEALS_DS && COMPANY_DEALS_PROP in triggerProps && COMPANY_TITLE_PROP in triggerProps);

    if (!isDeal && !isCompany) {
      return {
        skipped: "unrecognized-page-type",
        triggerPageId,
        parentDataSource: parentDs,
        properties: Object.keys(triggerProps).slice(0, 30),
      } satisfies Outcome;
    }

    let company: CompanySnapshot;
    let deal: DealSnapshot | null = null;

    if (isDeal) {
      deal = readDeal(triggerPage);
      // Stage gate, free: a native Deals trigger fires on every Status or
      // Company change, so most deal runs end here.
      if (!XERO_STATUSES.has(deal.status)) {
        return {
          skipped: "deal-stage-not-ready",
          dealId: deal.pageId,
          dealName: deal.name,
          status: deal.status,
        } satisfies Outcome;
      }
      if (!deal.companyId) {
        return { skipped: "deal-has-no-company", dealId: deal.pageId, dealName: deal.name } satisfies Outcome;
      }
      // Already in Xero? Ask the mirror Table first (free); only a company the
      // Table doesn't know as linked costs the company read below, which the
      // create path needs anyway and which re-checks the guard fresh.
      const dealCompanyId = deal.companyId;
      const mirroredForDeal = await ctx.step("lookup-deal-company-in-table", async () => {
        const res = await sdk.listTableRecords({
          table: COMPANY_IDS_TABLE,
          keyMode: "names",
          filters: [{ fieldKey: TABLE_KEY_FIELD, operator: "exact", value: dealCompanyId }],
          pageSize: 10,
        });
        const rows = (res.data ?? []).slice().sort((a: any, b: any) => (a.id < b.id ? -1 : 1));
        if (!rows.length) return { found: false, xeroContactId: "" };
        return { found: true, xeroContactId: firstString((rows[0] as any).data?.[TABLE_XERO_ID_FIELD]).trim() };
      });
      if (mirroredForDeal.xeroContactId && !previewOnly) {
        return {
          skipped: "already-in-xero",
          companyId: dealCompanyId,
          dealId: deal.pageId,
          xeroContactId: mirroredForDeal.xeroContactId,
          guard: "table",
        } satisfies Outcome;
      }
      const companyPage = await ctx.step("fetch-company-page", async () => {
        const res = await sdk.fetch(`${NOTION_API}/pages/${deal!.companyId}`, {
          connection: NOTION_CONNECTION,
          headers: { "Notion-Version": NOTION_VERSION },
        });
        if (!res.ok) {
          throw new Error(`Notion get company ${deal!.companyId} failed (${res.status}): ${await res.text()}`);
        }
        return res.json();
      });
      company = readCompany(companyPage);
    } else {
      company = readCompany(triggerPage);
      // The payload never carries `Xero Contact ID` (property-level
      // permissions), so the guard below would be blind. Read it from the
      // Company IDs Table instead, which notion-companies-to-zapier-table
      // mirrors from Notion within a minute or so (free). No row means the
      // mirror doesn't know this company: read Notion rather than guess.
      if (!(COMPANY_XERO_ID_PROP in triggerProps)) {
        const mirrored = await ctx.step("lookup-xero-id-in-table", async () => {
          const res = await sdk.listTableRecords({
            table: COMPANY_IDS_TABLE,
            keyMode: "names",
            filters: [{ fieldKey: TABLE_KEY_FIELD, operator: "exact", value: company.pageId }],
            pageSize: 10,
          });
          const rows = (res.data ?? []).slice().sort((a: any, b: any) => (a.id < b.id ? -1 : 1));
          if (!rows.length) return { found: false, xeroContactId: "" };
          return { found: true, xeroContactId: firstString((rows[0] as any).data?.[TABLE_XERO_ID_FIELD]).trim() };
        });
        if (mirrored.found) {
          company.xeroContactId = mirrored.xeroContactId;
        } else {
          const companyPage = await ctx.step("fetch-company-page", async () => {
            const res = await sdk.fetch(`${NOTION_API}/pages/${company.pageId}`, {
              connection: NOTION_CONNECTION,
              headers: { "Notion-Version": NOTION_VERSION },
            });
            if (!res.ok) {
              throw new Error(`Notion get company ${company.pageId} failed (${res.status}): ${await res.text()}`);
            }
            return res.json();
          });
          company = readCompany(companyPage);
        }
      }
    }

    // 3. Idempotence guard, carried over from the classic Zap's Table lookup.
    //    On the deal path the Table has already been asked (free) and this
    //    re-checks the freshly read company page, which is newer than the
    //    mirror. On the button path it is the Table value or, with no Table
    //    row, the company page.
    //
    //    `previewOnly` deliberately walks PAST this guard and reports it as
    //    `wouldSkip` instead. Every company that has a billing contact today
    //    also already has a Xero id, so returning here would make the
    //    two-person shape untestable without writing to Xero.
    if (company.xeroContactId && !previewOnly) {
      return {
        skipped: "already-in-xero",
        companyId: company.pageId,
        company: company.name,
        xeroContactId: company.xeroContactId,
      } satisfies Outcome;
    }

    if (!company.name) {
      return { skipped: "company-has-no-name", companyId: company.pageId } satisfies Outcome;
    }

    // 4. A company with no deal at all is out of scope — same as the classic
    //    Zap's "Deals relation exists" filter. When the button fired on a
    //    company, take its first deal, which is what the classic Zap did.
    if (!deal) {
      const dealId = company.dealIds[0];
      if (!dealId) {
        return {
          skipped: "company-has-no-deals",
          companyId: company.pageId,
          company: company.name,
        } satisfies Outcome;
      }
      const dealPage = await ctx.step("fetch-deal-page", async () => {
        const res = await sdk.fetch(`${NOTION_API}/pages/${dealId}`, {
          connection: NOTION_CONNECTION,
          headers: { "Notion-Version": NOTION_VERSION },
        });
        if (!res.ok) {
          throw new Error(`Notion get deal ${dealId} failed (${res.status}): ${await res.text()}`);
        }
        return res.json();
      });
      deal = readDeal(dealPage);
    }

    // 5. Read the two candidate people. Either may be absent.
    let billingContact: Person | null = null;
    if (company.billingContactId) {
      const page = await ctx.step("fetch-billing-contact", async () => {
        const res = await sdk.fetch(`${NOTION_API}/pages/${company.billingContactId}`, {
          connection: NOTION_CONNECTION,
          headers: { "Notion-Version": NOTION_VERSION },
        });
        if (!res.ok) {
          throw new Error(
            `Notion get billing contact ${company.billingContactId} failed (${res.status}): ${await res.text()}`,
          );
        }
        return res.json();
      });
      billingContact = readPerson(page);
    }

    let dealContact: Person | null = null;
    const sameParty = sameNotionId(company.billingContactId, deal.contactId);
    if (deal.contactId && !sameParty) {
      const page = await ctx.step("fetch-deal-contact", async () => {
        const res = await sdk.fetch(`${NOTION_API}/pages/${deal!.contactId}`, {
          connection: NOTION_CONNECTION,
          headers: { "Notion-Version": NOTION_VERSION },
        });
        if (!res.ok) {
          throw new Error(
            `Notion get deal contact ${deal!.contactId} failed (${res.status}): ${await res.text()}`,
          );
        }
        return res.json();
      });
      dealContact = readPerson(page);
    }

    // 6. Who goes on the Xero contact.
    //
    //    The billing contact is the primary person when there is one, and the
    //    deal contact rides along as Xero's secondary "contact person" only
    //    when it is a DIFFERENT human. Otherwise the single known person is
    //    the primary and there is no secondary.
    //
    //    The classic Zap only covered two of these four combinations: its
    //    Path A demanded billing != deal contact and its Path C demanded no
    //    billing contact at all, so "billing == deal contact" and "billing but
    //    no deal contact" matched no path and silently produced nothing. Both
    //    now land on the single-person shape.
    const primary = hasIdentity(billingContact) ? billingContact : hasIdentity(dealContact) ? dealContact : null;
    const secondary =
      hasIdentity(billingContact) && hasIdentity(dealContact) && !sameParty ? dealContact : null;

    if (!primary) {
      return {
        skipped: "no-usable-contact",
        companyId: company.pageId,
        company: company.name,
        dealId: deal.pageId,
        billingContactId: company.billingContactId,
        dealContactId: deal.contactId,
      } satisfies Outcome;
    }

    const contactInputs: Record<string, unknown> = {
      organization: XERO_ORGANIZATION,
      name: company.name,
      first_name: primary.firstName,
      last_name: primary.lastName,
      email_address: primary.email,
    };
    if (company.accountNumber) contactInputs.account_number = company.accountNumber;
    if (secondary) {
      contactInputs.contact_person__first_name = secondary.firstName;
      contactInputs.contact_person__last_name = secondary.lastName;
      contactInputs.contact_person__email_address = secondary.email;
      contactInputs.contact_person__include_in_emails = true;
    }

    const plan = {
      triggerSource,
      companyId: company.pageId,
      company: company.name,
      dealId: deal.pageId,
      deal: deal.name,
      primaryContactId: primary.pageId,
      secondaryContactId: secondary ? secondary.pageId : null,
      shape: secondary ? "billing-primary-with-deal-contact-person" : "single-person",
      xeroInputs: contactInputs,
    };

    // `previewOnly` resolves the whole chain and reports what WOULD be sent.
    // Xero's Create/Update Contact matches on name, so a careless test run
    // against a real company overwrites the live contact's people — this is
    // how the Notion side gets validated without that risk.
    if (previewOnly) {
      return {
        previewOnly: true,
        wouldSkip: company.xeroContactId ? "already-in-xero" : null,
        existingXeroContactId: company.xeroContactId || null,
        ...plan,
      } satisfies Outcome;
    }

    // 7. Create (or update, if Xero already knows this name) the contact.
    const created = await ctx.step("create-xero-contact", async () =>
      sdk.runAction({
        appKey: XERO_APP_KEY,
        actionType: "write",
        actionKey: "contact",
        connection: XERO_CONNECTION,
        inputs: contactInputs,
      }),
    );

    // 8. Write the id back so the guard in step 3 has teeth on the next run.
    //    notion-companies-to-zapier-table mirrors this property into the
    //    Company IDs Table, so the Table stays correct with no work here.
    const xeroContactId = extractXeroContactId(created);
    let writeBack: string;
    if (!xeroContactId) {
      console.log(
        `WARNING: created the Xero contact for "${company.name}" but could not read a contact id out of ` +
          `the action result, so ${COMPANY_XERO_ID_PROP} was left empty. Result keys: ` +
          `${JSON.stringify(Object.keys((created as any)?.data?.[0] ?? {})).slice(0, 300)}`,
      );
      writeBack = "skipped-no-contact-id";
    } else {
      await ctx.step("write-xero-id-to-notion", async () => {
        const res = await sdk.fetch(`${NOTION_API}/pages/${company.pageId}`, {
          connection: NOTION_CONNECTION,
          method: "PATCH",
          headers: {
            "Notion-Version": NOTION_VERSION,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            properties: {
              [COMPANY_XERO_ID_PROP]: { rich_text: [{ text: { content: xeroContactId } }] },
            },
          }),
        });
        if (!res.ok) {
          throw new Error(
            `Notion write-back of ${COMPANY_XERO_ID_PROP} to ${company.pageId} failed (${res.status}): ${await res.text()}`,
          );
        }
        return res.json();
      });
      writeBack = "written";
    }

    console.log(
      `created Xero contact "${company.name}" (${xeroContactId || "id unknown"}) from deal "${deal.name}" ` +
        `— primary ${primary.email || primary.firstName || primary.pageId}` +
        (secondary ? `, contact person ${secondary.email || secondary.firstName || secondary.pageId}` : ""),
    );

    return { created: true, xeroContactId, writeBack, ...plan } satisfies Outcome;
  },
);

export default workflow;
