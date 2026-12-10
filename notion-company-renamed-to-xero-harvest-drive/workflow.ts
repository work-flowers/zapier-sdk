// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/notion-company-renamed-to-xero-harvest-drive
import { defineDurable } from "@zapier/zapier-durable";
import { createZapierSdk } from "@zapier/zapier-sdk";
import { z } from "zod";

const sdk = createZapierSdk();

// --- Bindings ----------------------------------------------------------------
const NOTION_CONNECTION = "notion_wf"; // work.flowers workspace connection
const NOTION_API = "https://api.notion.com/v1";
const NOTION_VERSION = "2026-12-01";

const XERO_APP_KEY = "XeroCLIAPI";
const XERO_CONNECTION = "xero_wf";
/** Xero organisation ("tenant") — work.flowers. */
const XERO_ORGANIZATION = "62699a8c-3351-40e8-9265-bdca5e037b03";
/** "Update Contact Name" custom action on the Xero app. */
const XERO_RENAME_CONTACT = "ae:515080";

const HARVEST_APP_KEY = "HarvestCLIAPI";
const HARVEST_CONNECTION = "harvest_wf";
/** "Update Client Name" custom action on the Harvest app. */
const HARVEST_RENAME_CLIENT = "ae:541562";

const DRIVE_APP_KEY = "GoogleDriveCLIAPI";
const DRIVE_CONNECTION = "gdrive";

/** [Table] Company IDs — the Notion Companies mirror owned by
 *  notion-companies-to-zapier-table. Written here too so the rename lands
 *  immediately rather than waiting on the mirror's own webhook. */
const TABLE_ID = "01JM8PH8YM93A482M8BFZ6WKW6";
const TABLE_KEY_FIELD = "Notion Page ID";
const TABLE_NAME_FIELD = "Company Name";
/** Written only by the mirror; read here to spot a stale trigger item. */
const TABLE_LAST_EDITED_FIELD = "Notion Last Edited";

// Notion Companies properties this workflow reads.
const NAME_PROP = "Company Name";
const XERO_ID_PROP = "Xero Contact ID";
const HARVEST_ID_PROP = "Harvest Client ID";
const DRIVE_FOLDER_PROP = "Google Drive Folder ID";
const COMPANY_PROPS = [NAME_PROP, XERO_ID_PROP, HARVEST_ID_PROP, DRIVE_FOLDER_PROP] as const;

// z.unknown() on purpose: a payload can arrive as a (double-encoded) string, so
// nothing may be rejected before normalizeInput runs. The cast only satisfies
// @zapier/zapier-durable >= 0.15, whose inputSchema type wants an object
// result; at run time z.unknown() still accepts every input unchanged.
const InputSchema = z.unknown() as unknown as z.ZodType<Record<string, unknown>>;

// --- Helpers -----------------------------------------------------------------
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

/**
 * A touch of the public catch URL with nothing in it — a browser visit, a curl
 * to check it is live, a "test" from the classic Zap's editor before it has
 * sample data. Skipped, never thrown (shared rules: webhook-trigger durables).
 */
function isEmptyPing(raw: unknown): boolean {
  if (raw === null || raw === undefined || raw === "") return true;
  if (typeof raw !== "object") return false;
  const WRAPPER_KEYS = new Set(["querystring", "headers", "params", "body", "query"]);
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!WRAPPER_KEYS.has(key)) return false;
    if (value === null || value === undefined || value === "") continue;
    if (typeof value === "object" && Object.keys(value as object).length === 0) continue;
    return false; // a wrapper with something in it — treat as a real event
  }
  return true;
}

/**
 * The classic hand-off Zap's payload. Its top-level `id` is
 * `<page id>_<last_edited_time>` — NOT the page id — because the durable
 * runtime drops any catch-hook POST whose top-level `id` it has already seen
 * (Zapier bug W6ZE93-VMEWP). Forwarding the bare page id would bring back the
 * exact bug the hand-off exists to route around. The page id itself travels
 * in `page_id`.
 */
const HANDOFF_SOURCE = "classic-handoff";

function extractPageId(raw: unknown): string {
  if (!raw) throw new Error("No input provided to workflow.");
  if (typeof raw === "string") return raw.trim();
  const o = raw as Record<string, any>;
  if (o.source === HANDOFF_SOURCE) {
    // Never fall back to `id` here: on this path it is the dedupe key.
    const pageId = typeof o.page_id === "string" ? o.page_id.trim() : "";
    if (!pageId) {
      throw new Error(
        `Classic hand-off payload has no page_id: ${JSON.stringify(raw).slice(0, 300)}`,
      );
    }
    return pageId;
  }
  const candidate =
    o.page_id ||
    o.pageId ||
    (o.data && (o.data.id || o.data.page_id)) ||
    o.id ||
    (o.page && o.page.id);
  if (!candidate) {
    throw new Error(
      `Could not find a Notion page id in the trigger payload: ${JSON.stringify(raw).slice(0, 300)}`,
    );
  }
  return String(candidate).trim();
}

/** Notion page ids must be dashed wherever they are used as a key. */
function dashUuid(id: string): string {
  const hex = id.replace(/-/g, "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) return id;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function plainText(rich: any): string {
  return (Array.isArray(rich) ? rich : []).map((t) => t?.plain_text ?? "").join("").trim();
}

type Company = {
  pageId: string;
  name: string;
  xeroContactId: string;
  harvestClientId: string;
  driveFolderId: string;
};

async function fetchCompany(pageId: string): Promise<Company> {
  const res = await sdk.fetch(`${NOTION_API}/pages/${pageId}`, {
    connection: NOTION_CONNECTION,
    headers: { "Notion-Version": NOTION_VERSION },
  });
  if (!res.ok) {
    throw new Error(`Notion get page ${pageId} failed (${res.status}): ${await res.text()}`);
  }
  const page: any = await res.json();
  const props = page.properties || {};
  return {
    pageId: dashUuid(String(page.id)),
    name: plainText(props[NAME_PROP]?.title),
    xeroContactId: plainText(props[XERO_ID_PROP]?.rich_text),
    harvestClientId: plainText(props[HARVEST_ID_PROP]?.rich_text),
    driveFolderId: plainText(props[DRIVE_FOLDER_PROP]?.rich_text),
  };
}

/**
 * The Company carried by the native Notion trigger item (Updated Data Source
 * Item), or the reason it can't be used. Free: no Notion read. The item's
 * `properties` are flattened to plain values, so text comes as strings, and it
 * includes properties with property-level permissions (the external-id fields),
 * because the trigger reads through the Zapier integration. Anything short of
 * that (a hand-off, a bare page id, a hand-run, a property missing or in an
 * unexpected shape) falls back to reading the page, so a changed item shape can
 * never blank an id and silently skip a system.
 */
function companyFromTriggerItem(
  raw: unknown,
  pageId: string,
): { company?: Company; lastEdited?: string; reason?: string } {
  const item = raw && typeof raw === "object" ? (raw as any) : undefined;
  if (!item || item.object !== "page") return { reason: "not-a-trigger-item" };
  if (dashUuid(String(item.id ?? "")) !== pageId) return { reason: "page-id-mismatch" };
  if (!item.last_edited_time) return { reason: "no-last-edited-time" };
  const props = item.properties;
  if (!props || typeof props !== "object") return { reason: "no-properties" };
  const missing = COMPANY_PROPS.filter((k) => !(k in props));
  if (missing.length) return { reason: `missing-properties: ${missing.join(", ")}` };
  const bad = COMPANY_PROPS.filter((k) => props[k] !== null && typeof props[k] !== "string");
  if (bad.length) return { reason: `unexpected-shape: ${bad.join(", ")}` };
  const str = (k: string) => String(props[k] ?? "").trim();
  return {
    company: {
      pageId,
      name: str(NAME_PROP),
      xeroContactId: str(XERO_ID_PROP),
      harvestClientId: str(HARVEST_ID_PROP),
      driveFolderId: str(DRIVE_FOLDER_PROP),
    },
    lastEdited: String(item.last_edited_time),
  };
}

type TableRow = { id: string; name: string; lastEdited: string };

/** The company's [Table] Company IDs row (lowest record id wins), or null. Free. */
async function findTableRow(pageId: string): Promise<TableRow | null> {
  const found = await sdk.listTableRecords({
    table: TABLE_ID,
    keyMode: "names",
    filters: [{ fieldKey: TABLE_KEY_FIELD, operator: "exact", value: pageId }],
    pageSize: 100,
  });
  const records = (found.data ?? []).slice().sort((a: any, b: any) => (a.id < b.id ? -1 : 1));
  if (!records.length) return null;
  const r: any = records[0];
  return {
    id: String(r.id),
    name: String(r.data?.[TABLE_NAME_FIELD] ?? ""),
    lastEdited: String(r.data?.[TABLE_LAST_EDITED_FIELD] ?? ""),
  };
}

// --- Workflow ----------------------------------------------------------------
const workflow = defineDurable({
  name: "notion-company-renamed-to-xero-harvest-drive",
  description:
    "When a Notion Companies record is renamed, push the new name to its Xero contact, Harvest client, Google Drive client folder and its [Table] Company IDs row — each only if that system's id is on the page.",
  inputSchema: InputSchema,
  run: async (ctx, rawInput) => {
    const payload = normalizeInput(rawInput);
    if (isEmptyPing(payload)) {
      console.log("empty payload — treating as a ping of the catch URL, not an event");
      return { skipped: "empty-payload" };
    }
    // Anything non-empty without a usable page id throws in extractPageId —
    // an unrecognised shape is a real event we failed to read, never a skip.
    const pageId = dashUuid(extractPageId(payload));
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(pageId)) {
      throw new Error(`Not a Notion page id: ${JSON.stringify(pageId).slice(0, 120)}`);
    }

    // 1. The company's [Table] Company IDs row (free). Its "Notion Last Edited"
    //    is kept by the mirror Zap, so it also says whether a newer edit exists.
    const row = await ctx.step("read-company-ids-table", () => findTableRow(pageId));

    // 2. Take the Company from the native trigger item (free). Read the page
    //    from Notion (1 task) only when the item can't be used, or when the
    //    mirror has already seen a later edit than this item: every downstream
    //    write is a rename, so a stale item must never overwrite a newer name.
    const fromTrigger = companyFromTriggerItem(payload, pageId);
    let company: Company;
    let source: string;
    if (fromTrigger.company && row && row.lastEdited && fromTrigger.lastEdited! < row.lastEdited) {
      console.log(
        `trigger item (${fromTrigger.lastEdited}) is older than the mirror's (${row.lastEdited}); reading the page from Notion`,
      );
      company = await ctx.step("fetch-notion-company-stale", () => fetchCompany(pageId));
      source = "notion (stale trigger item)";
    } else if (fromTrigger.company) {
      company = fromTrigger.company;
      source = "trigger";
    } else {
      console.log(`trigger item not usable (${fromTrigger.reason}); reading the page from Notion`);
      company = await ctx.step("fetch-notion-company", () => fetchCompany(pageId));
      source = `notion (${fromTrigger.reason})`;
    }

    if (!company.name) {
      // A blank title is a real Notion state (a freshly created row). Renaming a
      // Xero contact, Harvest client or Drive folder to "" would be destructive.
      console.log(`company ${pageId} has no name — nothing safe to propagate`);
      return { skipped: "company-has-no-name", pageId, source };
    }

    // 3. Fan out. The classic Zap ran these as four independent paths, so one
    //    failing never blocked the others; `allSettled` keeps that property
    //    while still failing the run loudly at the end.
    const targets: string[] = [];
    const jobs: Array<Promise<unknown>> = [];

    // [Table] Company IDs — free (Tables API), so it goes first and always runs.
    targets.push("table");
    jobs.push(
      ctx.step("rename-in-company-ids-table", async () => {
        if (!row) return { skipped: "no-table-row" };
        if (row.name === company.name) return { skipped: "already-current" };
        await sdk.updateTableRecords({
          table: TABLE_ID,
          keyMode: "names",
          records: [{ id: row.id, data: { [TABLE_NAME_FIELD]: company.name } }],
        });
        return { updated: row.id };
      }),
    );

    if (company.xeroContactId) {
      targets.push("xero");
      jobs.push(
        ctx.step({
          name: "rename-xero-contact",
          maxAttempts: 3,
          retryDelaySeconds: 15,
          run: async () =>
            sdk.runAction({
              appKey: XERO_APP_KEY,
              actionType: "write",
              actionKey: XERO_RENAME_CONTACT,
              connection: XERO_CONNECTION,
              inputs: {
                contactId: company.xeroContactId,
                newName: company.name,
                xeroTenantId: XERO_ORGANIZATION,
              },
            }),
        }),
      );
    }

    if (company.harvestClientId) {
      targets.push("harvest");
      jobs.push(
        ctx.step({
          name: "rename-harvest-client",
          maxAttempts: 3,
          retryDelaySeconds: 15,
          run: async () =>
            sdk.runAction({
              appKey: HARVEST_APP_KEY,
              actionType: "write",
              actionKey: HARVEST_RENAME_CLIENT,
              connection: HARVEST_CONNECTION,
              inputs: { clientId: company.harvestClientId, newName: company.name },
            }),
        }),
      );
    }

    if (company.driveFolderId) {
      targets.push("drive");
      jobs.push(
        ctx.step({
          name: "rename-drive-folder",
          maxAttempts: 3,
          retryDelaySeconds: 15,
          run: async () =>
            sdk.runAction({
              appKey: DRIVE_APP_KEY,
              actionType: "write",
              actionKey: "update_file_name",
              connection: DRIVE_CONNECTION,
              inputs: {
                rename_folder: true,
                folder: company.driveFolderId,
                new_name: company.name,
              },
            }),
        }),
      );
    }

    const settled = await Promise.allSettled(jobs);

    const failures = settled
      .map((r, i) => ({ target: targets[i], reason: r.status === "rejected" ? r.reason : null }))
      .filter((f) => f.reason !== null);

    const renamed = settled
      .map((r, i) => (r.status === "fulfilled" ? targets[i] : null))
      .filter((t): t is string => t !== null);

    console.log(
      `company "${company.name}" (${pageId}, from ${source}) renamed in: ${renamed.join(", ") || "nothing"}` +
        (failures.length ? ` — failed: ${failures.map((f) => f.target).join(", ")}` : ""),
    );

    if (failures.length) {
      throw new Error(
        `Renamed "${company.name}" in ${renamed.join(", ") || "nothing"} but failed in ` +
          failures
            .map((f) => `${f.target} (${String((f.reason as Error)?.message ?? f.reason).slice(0, 200)})`)
            .join("; "),
      );
    }

    return { pageId, company: company.name, source, renamed };
  },
});

export default workflow;
