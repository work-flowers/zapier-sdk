// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/notion-contact-relations-to-zapier-table
import { defineDurable } from "@zapier/zapier-durable";
import { createZapierSdk } from "@zapier/zapier-sdk";
import { z } from "zod";

const sdk = createZapierSdk();

// --- Bindings ----------------------------------------------------------------
const NOTION_CONNECTION = "notion_wf"; // work.flowers workspace connection
const NOTION_API = "https://api.notion.com/v1";
const NOTION_VERSION = "2026-12-01";

// "[Mirror] Contact Relations": one row per Notion Contact, keyed on the
// dashed page id, holding the contact's Related Company and Deals relations as
// comma-separated dashed page ids. Read by email-db-updates instead of a paid
// Notion read of each linked contact.
const TABLE_ID = "01M9YK5J7ARTN1HHXAKAKQAWJ0";
const KEY_FIELD = "Contact Page ID";
const COMPANIES_FIELD = "Company Page IDs";
const DEALS_FIELD = "Deal Page IDs";
const LAST_EDITED_FIELD = "Notion Last Edited";

// Contacts properties mirrored here.
const COMPANY_PROP = "Related Company";
const DEALS_PROP = "Deals";

// z.unknown() on purpose: nothing may be rejected before normalizeInput runs.
// The cast only satisfies the inputSchema type, which wants an object result.
const InputSchema = z.unknown() as unknown as z.ZodType<Record<string, unknown>>;

// --- Helpers -------------------------------------------------------------------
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

/** True when the request carries no value at all (a ping, not an event). */
export function isEmptyPing(raw: unknown): boolean {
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

/** Dashed lowercase UUID, or "" when the value isn't one. */
export function dashUuid(id: unknown): string {
  const hex = String(id ?? "").replace(/-/g, "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) return "";
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Page ids from a relation value in any of the shapes it arrives in: the
 * trigger item's flattened array of ids (or of `{id}` objects), or the REST
 * `{type: "relation", relation: [{id}]}`. Null when the shape is unknown, so the
 * caller reads the page instead of blanking the column.
 */
export function relationIds(v: unknown): string[] | null {
  if (v === null || v === undefined || v === "") return [];
  let arr: unknown = v;
  if (!Array.isArray(arr) && typeof arr === "object") arr = (arr as any).relation;
  if (!Array.isArray(arr)) return null;
  const out: string[] = [];
  for (const x of arr) {
    const id = dashUuid(typeof x === "object" && x !== null ? (x as any).id : x);
    if (!id) return null;
    if (!out.includes(id)) out.push(id);
  }
  return out.sort();
}

export type Snapshot = {
  pageId: string;
  archived: boolean;
  /** Notion's last_edited_time, for reference only (see decide). */
  lastEdited: string;
  companies: string[];
  deals: string[];
};

/** Snapshot from a page object: the trigger item (flattened) or a REST page. */
export function snapshotFromPage(p: any): { snap?: Snapshot; reason?: string } {
  if (!p || typeof p !== "object") return { reason: "no-page" };
  const pageId = dashUuid(p.id);
  if (!pageId) return { reason: "no-page-id" };
  const props = p.properties;
  if (!props || typeof props !== "object") return { reason: "no-properties" };
  if (!(COMPANY_PROP in props) || !(DEALS_PROP in props)) return { reason: "missing-relations" };
  const companies = relationIds(props[COMPANY_PROP]);
  const deals = relationIds(props[DEALS_PROP]);
  if (!companies || !deals) return { reason: "unexpected-relation-shape" };
  return {
    snap: {
      pageId,
      archived: Boolean(p.archived || p.is_archived || p.in_trash),
      lastEdited: String(p.last_edited_time ?? ""),
      companies,
      deals,
    },
  };
}

// Paid: one sdk.fetch = 1 task. Only when the trigger item can't be used.
async function fetchSnapshot(pageId: string): Promise<Snapshot> {
  const res = await sdk.fetch(`${NOTION_API}/pages/${pageId}`, {
    connection: NOTION_CONNECTION,
    headers: { "Notion-Version": NOTION_VERSION },
  });
  if (!res.ok) throw new Error(`Notion get page failed (${res.status}): ${await res.text()}`);
  const { snap, reason } = snapshotFromPage(await res.json());
  if (!snap) throw new Error(`Notion page ${pageId} unreadable: ${reason}`);
  return snap;
}

async function findRecords(pageId: string): Promise<any[]> {
  const res = await sdk.listTableRecords({
    table: TABLE_ID,
    keyMode: "names",
    filters: [{ fieldKey: KEY_FIELD, operator: "exact", value: pageId }],
    pageSize: 100,
  });
  // Deterministic winner: earliest ULID first.
  return (res.data ?? []).slice().sort((a: any, b: any) => (a.id < b.id ? -1 : 1));
}

function rowData(snap: Snapshot): Record<string, string> {
  return {
    [COMPANIES_FIELD]: snap.companies.join(","),
    [DEALS_FIELD]: snap.deals.join(","),
    [LAST_EDITED_FIELD]: snap.lastEdited,
  };
}

function rowMatches(record: any, snap: Snapshot): boolean {
  const ids = (v: unknown) =>
    String(v ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .sort()
      .join(",");
  return (
    ids(record?.data?.[COMPANIES_FIELD]) === snap.companies.join(",") &&
    ids(record?.data?.[DEALS_FIELD]) === snap.deals.join(",")
  );
}

/**
 * What to do with an existing row, given a snapshot. Pure, so it is
 * unit-tested.
 *
 * Ordering can't come from Notion's last_edited_time: a relation edited from
 * the other side (a Company's Contacts, a Deal's contact) fires the Contacts
 * trigger but leaves the contact's last_edited_time where it was (seen
 * 2026-12-16), so two such edits carry the same, old timestamp. So:
 * - A new-item snapshot never overwrites a row: creation is the oldest state a
 *   contact has, so a row already there is at least as new.
 * - An updated-properties snapshot is the latest event, so it wins whenever
 *   it differs. Two edits to one contact delivered out of order within seconds
 *   would leave the earlier one in the row until the next edit; accepted, as
 *   checking would cost a Notion read on every run.
 */
export function decide(matches: boolean, isNew: boolean): "unchanged" | "write" | "skip-new" {
  if (isNew) return "skip-new";
  return matches ? "unchanged" : "write";
}

async function upsert(snap: Snapshot, isNew: boolean): Promise<string> {
  const existing = await findRecords(snap.pageId);

  if (snap.archived) {
    if (!existing.length) return "archived-noop";
    await sdk.deleteTableRecords({ table: TABLE_ID, records: existing.map((r: any) => r.id) });
    return `archived-deleted-${existing.length}`;
  }

  if (!existing.length) {
    await sdk.createTableRecords({
      table: TABLE_ID,
      keyMode: "names",
      records: [{ data: { [KEY_FIELD]: snap.pageId, ...rowData(snap) } }],
    });
    // A concurrent run may have created too: keep the earliest ULID.
    const after = await findRecords(snap.pageId);
    if (after.length > 1) {
      await sdk.deleteTableRecords({ table: TABLE_ID, records: after.slice(1).map((r: any) => r.id) });
      return `created-deduped-${await update(after[0], snap, isNew)}`;
    }
    return "created";
  }

  if (existing.length > 1) {
    await sdk.deleteTableRecords({ table: TABLE_ID, records: existing.slice(1).map((r: any) => r.id) });
  }
  return update(existing[0], snap, isNew);
}

async function update(record: any, snap: Snapshot, isNew: boolean): Promise<string> {
  const d = decide(rowMatches(record, snap), isNew);
  if (d !== "write") return d;
  await sdk.updateTableRecords({
    table: TABLE_ID,
    keyMode: "names",
    records: [{ id: record.id, data: rowData(snap) }],
  });
  return "updated";
}

// --- Workflow ------------------------------------------------------------------
const workflow = defineDurable({
  name: "notion-contact-relations-to-zapier-table",
  description:
    "Mirror each Notion Contact's Related Company and Deals relations into the [Mirror] Contact Relations Zapier Table, keyed on the contact's page id, so email-db-updates reads them free instead of reading the contact. Built from the native Notion trigger item (0 tasks); reads Notion only when the item can't be used.",
  inputSchema: InputSchema,
  run: async (ctx, rawInput) => {
    const norm = normalizeInput(rawInput);
    if (isEmptyPing(norm)) {
      console.log("empty payload — a ping, not an event");
      return { skipped: "empty-payload" };
    }

    const item = norm as any;
    const pageId = dashUuid(item?.id ?? item?.data?.id ?? item?.pageId);
    if (!pageId) {
      throw new Error("No Notion page id in trigger item: " + JSON.stringify(norm).slice(0, 300));
    }
    // The updated-properties item names what changed; the new-item one doesn't.
    const isNewItem = !Array.isArray(item?.changed_properties);

    let paidFetches = 0;
    let source = isNewItem ? "trigger-new" : "trigger-updated";
    const parsed = snapshotFromPage(item?.object === "page" ? item : null);
    let snap: Snapshot;
    if (parsed.snap) {
      snap = parsed.snap;
    } else {
      console.log(`trigger item not usable (${parsed.reason}); reading the contact`);
      snap = await ctx.step("fetch-contact", () => fetchSnapshot(pageId));
      paidFetches++;
      source = `notion (${parsed.reason})`;
    }

    // A fresh Notion read is the current state, so it may overwrite too.
    const isNew = isNewItem && Boolean(parsed.snap);
    const outcome = await ctx.step("upsert-row", () => upsert(snap, isNew));

    return {
      pageId,
      source,
      outcome,
      companies: snap.companies.length,
      deals: snap.deals.length,
      paidFetches,
    };
  },
});

export default workflow;
