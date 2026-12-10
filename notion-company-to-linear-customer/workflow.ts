// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/notion-company-to-linear-customer
import { defineDurable, type DurableContext } from "@zapier/zapier-durable";
import { createZapierSdk } from "@zapier/zapier-sdk";
import { z } from "zod";

const sdk = createZapierSdk();

// --- Bindings ----------------------------------------------------------------
const NOTION_CONNECTION = "notion_wf"; // work.flowers workspace connection
const NOTION_API = "https://api.notion.com/v1";
const NOTION_VERSION = "2026-12-01";

const LINEAR_APP_KEY = "LinearCLIAPI";
const LINEAR_CONNECTION = "linear_wf";

// [Table] Company IDs, mirrored from Notion Companies by
// notion-companies-to-zapier-table and keyed on the dashed page id. Read
// only for the COM-n id, which the trigger item leaves out. Table reads are free.
const COMPANY_IDS_TABLE = "01JM8PH8YM93A482M8BFZ6WKW6";
const TABLE_KEY_FIELD = "Notion Page ID";
const TABLE_UID_FIELD = "Notion Company ID";

// --- Notion property names ----------------------------------------------------
const COMPANY_TITLE_PROP = "Company Name";
const COMPANY_WEBSITE_PROP = "Website";
const COMPANY_DEALS_PROP = "Deals";
const COMPANY_UID_PROP = "ID"; // unique_id, prefix COM
const COMPANY_LINEAR_ID_PROP = "Linear Customer ID";

const InputSchema = z.unknown();
type Input = Record<string, unknown>;
type Outcome = Record<string, unknown>;

// --- Helpers ------------------------------------------------------------------

function normalizeInput(rawInput: unknown): unknown {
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

function dashUuid(id: string): string {
  const hex = id.replace(/-/g, "").toLowerCase();
  if (hex.length !== 32) return id.trim();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function plainText(rich: unknown): string {
  if (!Array.isArray(rich)) return "";
  return rich
    .map((r: any) => firstString(r?.plain_text) || firstString(r?.text?.content))
    .join("")
    .trim();
}

function relationIds(prop: unknown): string[] {
  const rel = (prop as any)?.relation;
  if (!Array.isArray(rel)) return [];
  return rel
    .map((r: any) => firstString(r?.id))
    .filter((id) => id.length > 0)
    .map(dashUuid);
}

/** The polling trigger delivers the changed page; hand-replays can pass a
 *  bare id. Same extraction as the webhook durables. */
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

/** First item of a runAction result ({ data: [...] } or a bare array). */
function firstResult(res: unknown): any {
  const rows = (res as any)?.data;
  if (Array.isArray(rows)) return rows[0];
  return Array.isArray(res) ? (res as any[])[0] : res;
}

/** Bare hostname out of a Website url — Linear wants domains, not URLs. */
function toDomain(url: string): string {
  const t = url.trim();
  if (!t) return "";
  try {
    return new URL(t.includes("://") ? t : `https://${t}`).hostname.replace(/^www\./, "");
  } catch {
    return t.replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0];
  }
}

/** Linear's createCustomer wraps its payload GraphQL-style. */
function extractCustomerId(res: unknown): string {
  const row = firstResult(res);
  return (
    firstString(row?.data?.customerCreate?.customer?.id) ||
    firstString(row?.customerCreate?.customer?.id) ||
    firstString(row?.customer?.id) ||
    firstString(row?.id)
  );
}

/** Every string reachable in a Zapier action error — message, detail, the
 *  errors[] items, the cause chain. Linear's own rejection sentences can
 *  surface in any of them. */
function collectErrorStrings(err: unknown): string[] {
  const seen: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === "string") {
      seen.push(value);
      return;
    }
    if (!value || typeof value !== "object") return;
    const o = value as Record<string, unknown>;
    collect(o.message);
    collect(o.detail);
    collect(o.cause);
    if (Array.isArray(o.errors)) for (const item of o.errors) collect(item);
  };
  collect(err);
  return seen;
}

/** Linear refuses a create whose domain, or external id, is already held by
 *  another customer — "A customer with one of these domains already exists"
 *  and "A customer with one of these external IDs already exists" (Zapier
 *  Error Triage ticket 52: Masjid Al-Falah / alfalah.sg, 2026-09-23; National
 *  University of Singapore / COM-n, 2026-10-16). Zapier reports both as a
 *  `partner_error` at HTTP 200, which the durable runtime treats as
 *  retryable: five identical attempts, then a StepExhaustedError that
 *  replaces Linear's own sentence with "exhausted all retry attempts". Match
 *  each sentence narrowly — pure predicates, exported so they can be tested
 *  — so every other failure (a genuine firewall refusal, a 5xx, a rate
 *  limit) still throws and stays retryable. */
export function isDomainAlreadyExistsError(err: unknown): boolean {
  return collectErrorStrings(err).some((text) =>
    text.toLowerCase().includes("customer with one of these domains already exists"),
  );
}

export function isExternalIdAlreadyExistsError(err: unknown): boolean {
  return collectErrorStrings(err).some((text) =>
    text.toLowerCase().includes("customer with one of these external ids already exists"),
  );
}

// --- Company snapshot ---------------------------------------------------------

type CompanySnapshot = {
  archived: boolean;
  companyName: string;
  website: string;
  dealIds: string[];
  existingCustomerId: string;
  companyUid: string; // COM-n, "" when not known yet
};

/** From a Notion page object (the REST API response). */
function snapshotFromPage(page: any): CompanySnapshot {
  const props = page?.properties ?? {};
  const uid = props[COMPANY_UID_PROP]?.unique_id;
  return {
    archived: Boolean(page?.archived || page?.in_trash),
    companyName: plainText(props[COMPANY_TITLE_PROP]?.title),
    website: firstString(props[COMPANY_WEBSITE_PROP]?.url).trim(),
    dealIds: relationIds(props[COMPANY_DEALS_PROP]),
    existingCustomerId: plainText(props[COMPANY_LINEAR_ID_PROP]?.rich_text),
    companyUid:
      uid?.number != null ? `${firstString(uid.prefix) ? `${uid.prefix}-` : ""}${uid.number}` : "",
  };
}

const TRIGGER_STRING_PROPS = [COMPANY_TITLE_PROP, COMPANY_WEBSITE_PROP, COMPANY_LINEAR_ID_PROP] as const;

/**
 * From a native Notion trigger item (Updated Data Source Item Properties). Its
 * `properties` are flattened to plain values: title, url and text come as
 * strings (or null), a relation as an array of page-id strings. It includes
 * properties with property-level permissions, but never the `ID` unique id, so
 * companyUid is always "" here. Any missing property or unexpected shape is a
 * reason to read the page instead, never a value to guess.
 */
export function snapshotFromTriggerItem(
  raw: unknown,
  pageId: string,
): { snap?: CompanySnapshot; reason?: string } {
  const item = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as any) : undefined;
  if (!item || item.object !== "page") return { reason: "not-a-trigger-item" };
  if (dashUuid(firstString(item.id)) !== pageId) return { reason: "page-id-mismatch" };
  const props = item.properties;
  if (!props || typeof props !== "object") return { reason: "no-properties" };
  const wanted: string[] = [...TRIGGER_STRING_PROPS, COMPANY_DEALS_PROP];
  const missing = wanted.filter((k) => !(k in props));
  if (missing.length) return { reason: `missing-properties: ${missing.join(", ")}` };
  const bad: string[] = TRIGGER_STRING_PROPS.filter(
    (k) => props[k] !== null && typeof props[k] !== "string",
  );
  const deals = props[COMPANY_DEALS_PROP];
  if (deals !== null && !(Array.isArray(deals) && deals.every((d: unknown) => typeof d === "string"))) {
    bad.push(COMPANY_DEALS_PROP);
  }
  if (bad.length) return { reason: `unexpected-shape: ${bad.join(", ")}` };
  const str = (k: string) => firstString(props[k]).trim();
  return {
    snap: {
      archived: Boolean(item.archived || item.is_archived || item.in_trash),
      companyName: str(COMPANY_TITLE_PROP),
      website: str(COMPANY_WEBSITE_PROP),
      dealIds: ((deals ?? []) as string[]).filter((d) => d.trim()).map(dashUuid),
      existingCustomerId: str(COMPANY_LINEAR_ID_PROP),
      companyUid: "",
    },
  };
}

/** True when the gates below would let this company through to createCustomer. */
function wouldCreate(s: CompanySnapshot): boolean {
  return s.dealIds.length > 0 && !s.existingCustomerId && Boolean(s.companyName);
}

// --- Workflow -----------------------------------------------------------------

const workflow = defineDurable<Input, unknown>(
  "notion-company-to-linear-customer",
  async (ctx: DurableContext, rawInput: Input) => {
    const payload = normalizeInput(InputSchema.parse(rawInput));
    const companyPageId = extractPageId(payload);

    // 1. Read the company from the trigger item (free). The native trigger's
    //    item carries the page with flattened properties, but never the `ID`
    //    unique id. Anything else (a hand replay with a bare id, an item that
    //    lacks a property we read) falls back to reading the page (1 task).
    let snap: CompanySnapshot | undefined;
    const fromItem = snapshotFromTriggerItem(payload, companyPageId);
    if (fromItem.snap) {
      snap = fromItem.snap;
    } else {
      console.log(`trigger item not used (${fromItem.reason}); reading the page from Notion`);
    }

    // 1b. Only a run that would create a customer needs the COM-n id. The
    //     [Table] Company IDs mirror holds it (free); a company too new for the
    //     mirror falls back to a Notion read.
    if (snap && !snap.archived && wouldCreate(snap)) {
      const tableUid = await ctx.step("find-company-uid-in-table", async () => {
        const res = await sdk.listTableRecords({
          table: COMPANY_IDS_TABLE,
          keyMode: "names",
          filters: [{ fieldKey: TABLE_KEY_FIELD, operator: "exact", value: companyPageId }],
          pageSize: 10,
        });
        for (const row of (res as any)?.data ?? []) {
          const v = firstString(row?.data?.[TABLE_UID_FIELD]).trim();
          if (/^COM-\d+$/.test(v)) return v;
        }
        return "";
      });
      if (tableUid) {
        snap = { ...snap, companyUid: tableUid };
      } else {
        console.log("COM-n id not in [Table] Company IDs; reading the page from Notion");
        snap = undefined;
      }
    }

    if (!snap) {
      const companyPage = await ctx.step("fetch-company-page", async () => {
        const res = await sdk.fetch(`${NOTION_API}/pages/${companyPageId}`, {
          connection: NOTION_CONNECTION,
          headers: { "Notion-Version": NOTION_VERSION },
        });
        if (!res.ok) {
          throw new Error(`Notion get company ${companyPageId} failed (${res.status}): ${await res.text()}`);
        }
        return res.json();
      });
      snap = snapshotFromPage(companyPage);
    }

    if (snap.archived) {
      return { skipped: "company-page-archived", companyPageId } satisfies Outcome;
    }

    const { companyName, website, dealIds, existingCustomerId, companyUid } = snap;

    // 2. Same gates as the classic Zap: a company only becomes a Linear
    //    customer once a deal is linked, and only once.
    if (dealIds.length === 0) {
      return { skipped: "no-deal-linked", companyPageId, company: companyName } satisfies Outcome;
    }
    if (existingCustomerId) {
      return {
        skipped: "already-in-linear",
        companyPageId,
        company: companyName,
        linearCustomerId: existingCustomerId,
      } satisfies Outcome;
    }
    if (!companyName) {
      return { skipped: "company-has-no-name", companyPageId } satisfies Outcome;
    }

    // 3. Create the customer. The COM-n unique id rides along as the external
    //    id (the classic Zap read the same value from [Table] Company IDs).
    const domain = toDomain(website);
    const inputs: Record<string, unknown> = { name: companyName };
    if (domain) inputs.domains = [domain];
    if (companyUid) inputs.externalIds = [companyUid];

    const created = await ctx.step("create-linear-customer", async () => {
      try {
        return {
          ok: true as const,
          result: await sdk.runAction({
            appKey: LINEAR_APP_KEY,
            actionType: "write",
            actionKey: "createCustomer",
            connection: LINEAR_CONNECTION,
            inputs,
          }),
        };
      } catch (err) {
        // A domain or external id another Linear customer already holds is a
        // settled state, not a transient fault: no number of retries can
        // change the answer, and letting the step exhaust itself buries
        // Linear's own message. Hand the collision kind back as an outcome so
        // the run finishes green with the reason in its output.
        if (isDomainAlreadyExistsError(err)) {
          return { ok: false as const, collision: "domain" as const };
        }
        if (isExternalIdAlreadyExistsError(err)) {
          return { ok: false as const, collision: "external-id" as const };
        }
        throw err;
      }
    });

    if (!created.ok) {
      // Nothing is written back: there is no customer id to write, and a
      // sentinel in Linear Customer ID would masquerade as one. The company
      // stays unlinked until a human points it at the existing Linear customer,
      // so name that in the run output rather than only in a log line.
      const heldValue =
        created.collision === "domain" ? `domain "${domain}"` : `external id "${companyUid}"`;
      console.log(
        `Linear already has a customer with ${heldValue} — "${companyName}" (${companyPageId}) was not created.`,
      );
      return {
        skipped:
          created.collision === "domain"
            ? "linear-domain-already-exists"
            : "linear-external-id-already-exists",
        companyPageId,
        company: companyName,
        domain: domain || null,
        externalId: companyUid || null,
      } satisfies Outcome;
    }

    const customerId = extractCustomerId(created.result);
    if (!customerId) {
      throw new Error(
        `Created a Linear customer for "${companyName}" but could not read a customer id out of the ` +
          `result: ${JSON.stringify(firstResult(created.result)).slice(0, 300)}`,
      );
    }

    // 4. Write the id back so the guard has teeth on the next run.
    //    notion-companies-to-zapier-table mirrors it into [Table] Company IDs.
    await ctx.step("write-customer-id-to-notion", async () => {
      const res = await sdk.fetch(`${NOTION_API}/pages/${companyPageId}`, {
        connection: NOTION_CONNECTION,
        method: "PATCH",
        headers: { "Notion-Version": NOTION_VERSION, "Content-Type": "application/json" },
        body: JSON.stringify({
          properties: {
            [COMPANY_LINEAR_ID_PROP]: { rich_text: [{ text: { content: customerId } }] },
          },
        }),
      });
      if (!res.ok) {
        throw new Error(
          `Notion write-back of ${COMPANY_LINEAR_ID_PROP} to ${companyPageId} failed (${res.status}): ${await res.text()}`,
        );
      }
      return res.json();
    });

    console.log(`created Linear customer "${companyName}" (${customerId})`);

    return {
      created: true,
      companyPageId,
      company: companyName,
      linearCustomerId: customerId,
      domain: domain || null,
      externalId: companyUid || null,
    } satisfies Outcome;
  },
);

export default workflow;
