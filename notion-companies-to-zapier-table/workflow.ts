// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/notion-companies-to-zapier-table
import { defineDurable } from "@zapier/zapier-durable";
import { createZapierSdk } from "@zapier/zapier-sdk";
import { z } from "zod";

const sdk = createZapierSdk();

// --- Bindings ----------------------------------------------------------------
const NOTION_CONNECTION = "notion_wf"; // work.flowers workspace connection
const NOTION_API = "https://api.notion.com/v1";
const NOTION_VERSION = "2026-12-01";

// Zapier Table mirroring the Notion Companies data source
// (21991b07-11ac-80b0-b787-000b3d3995f6). One row per company, keyed on
// "Notion Page ID" (dashed UUID).
const TABLE_ID = "01JM8PH8YM93A482M8BFZ6WKW6";
const KEY_FIELD = "Notion Page ID";
const LAST_EDITED_FIELD = "Notion Last Edited";

// Notion property -> table column. All mirrored 1:1 as plain strings; empty in
// Notion clears the table value (true mirror). "Slack Channel Is Archived" is
// deliberately NOT managed here (populated by other Zaps).
const RICH_TEXT_PROPS = [
  "Harvest Client ID",
  "Google Drive Folder ID",
  "Slack Channel ID",
  "Xero Contact ID",
] as const;
// "Linear Customer ID" and "Linear Team ID" were dropped 2026-12-10 when
// Linear was retired; their Table columns are no longer written.

// z.unknown() on purpose: a payload can arrive as a (double-encoded) string, so
// nothing may be rejected before normalizeInput runs. The cast only satisfies
// @zapier/zapier-durable >= 0.15, whose inputSchema type wants an object
// result; at run time z.unknown() still accepts every input unchanged.
const InputSchema = z.unknown() as unknown as z.ZodType<Record<string, unknown>>;

// --- Helpers -------------------------------------------------------------------
function normalizeInput(rawInput: unknown): unknown {
  // Trigger pipeline may deliver the body double-encoded; run_workflow single.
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
 * True when the request carries no value at all, so it is a ping of the catch
 * URL rather than an event: every leaf is "", null or undefined, and every
 * object or array is empty once those are set aside. Key names don't matter:
 * on 2026-12-08 ~27 catch hooks got `{"name":"","querystring":{}}` from
 * Zapier's side, and a wrapper-key list let that through to a throw. Anything
 * holding a real value (including `false` or `0`) is content, so a payload we
 * can't read an id from still throws below.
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

function extractPageId(raw: unknown): string {
  if (!raw) throw new Error("No input provided to workflow.");
  if (typeof raw === "string") return raw.trim();
  const o = raw as Record<string, any>;
  const candidate =
    o.page_id ||
    o.pageId ||
    (o.data && (o.data.id || o.data.page_id)) ||
    o.id ||
    (o.page && o.page.id) ||
    o["data.id"] ||
    o["data__id"];
  if (!candidate) {
    throw new Error(
      "Could not find a Notion page id in webhook payload: " +
        JSON.stringify(raw).slice(0, 300),
    );
  }
  return String(candidate).trim();
}

// Normalize a page id to the dashed-UUID form used as the table key.
function dashUuid(id: string): string {
  const hex = id.replace(/-/g, "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) return id;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function plainText(rich: any): string {
  return (Array.isArray(rich) ? rich : []).map((t) => t?.plain_text ?? "").join("").trim();
}

type PageSnapshot = {
  pageId: string;
  archived: boolean;
  lastEdited: string; // ISO timestamp from Notion
  data: Record<string, string>;
  // False when a column could not be read from the event (the native trigger
  // leaves out the `ID` unique-id property, so "Notion Company ID" is missing
  // unless the `ID Text` formula carries it).
  // Missing columns are left untouched on an update, and a create reads the
  // page from Notion first so a new row is never written half-filled.
  complete: boolean;
};

// Every property the snapshot reads. The payload is trusted only when it
// carries all of them: a missing key would otherwise clear that column, since
// an empty value in Notion clears the table value.
const REQUIRED_PROPS = ["Company Name", "ID", "Website", ...RICH_TEXT_PROPS] as const;

// Build the snapshot from a Notion page object: the API response, or the page
// a database automation sends in `data` (same shape, when the automation is
// set to include properties).
function snapshotFromPage(p: any): PageSnapshot {
  const props = p.properties || {};
  const uid = props["ID"]?.unique_id;
  const data: Record<string, string> = {
    "Company Name": plainText(props["Company Name"]?.title),
    "Notion Company ID":
      uid?.number != null ? `${uid.prefix ?? "COM"}-${uid.number}` : "",
    [LAST_EDITED_FIELD]: String(p.last_edited_time ?? ""),
  };
  const website = String(props["Website"]?.url ?? "").trim();
  if (website) data["Domain"] = website; // link field: leave untouched when empty
  for (const f of RICH_TEXT_PROPS) data[f] = plainText(props[f]?.rich_text);
  return {
    pageId: dashUuid(String(p.id)),
    archived: Boolean(p.archived || p.is_archived || p.in_trash),
    lastEdited: String(p.last_edited_time ?? ""),
    data,
    complete: true,
  };
}

// Mirrored properties the native trigger must carry for its item to be used.
// `ID` is not among them: the trigger's flattened properties never include
// the unique-id property.
const TRIGGER_PROPS = ["Company Name", "Website", ...RICH_TEXT_PROPS] as const;

// Formula property on Companies, `format(prop("ID"))`, that copies the unique
// id into a value the trigger item does carry (formulas arrive flattened as
// `{type: "string", string: "…"}`). Optional: while it is missing or empty,
// creating a row still reads the page from Notion for the Company ID.
const ID_TEXT_PROP = "ID Text";

/**
 * "COM-123" from the flattened `ID Text` formula, or "" when it can't be read.
 * Accepts the formula's string, a bare number, or digits only (prefixed with
 * COM, the Companies unique-id prefix the Notion read also defaults to).
 */
function companyIdFromTrigger(v: unknown): string {
  let raw: unknown = v;
  if (raw && typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    raw = o.string ?? o.number ?? "";
  }
  if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) return `COM-${raw}`;
  if (typeof raw !== "string") return "";
  const s = raw.trim();
  if (/^[0-9]+$/.test(s)) return `COM-${s}`;
  if (/^[A-Za-z][A-Za-z0-9-]*-[0-9]+$/.test(s)) return s;
  return "";
}

/**
 * The snapshot carried by a native Notion trigger item (New / Updated Data
 * Source Item). Its `properties` are flattened to plain values, so text comes
 * as strings. Unlike the database automation's webhook it includes properties
 * with property-level permissions (the four external-ID fields), because the
 * trigger reads through the Zapier integration, which has access to them.
 */
function snapshotFromTriggerItem(raw: unknown, pageId: string): { snap?: PageSnapshot; reason?: string } {
  const item = raw && typeof raw === "object" ? (raw as any) : undefined;
  if (!item || item.object !== "page") return { reason: "not-a-trigger-item" };
  if (dashUuid(String(item.id ?? "")) !== pageId) return { reason: "page-id-mismatch" };
  if (!item.last_edited_time) return { reason: "no-last-edited-time" };
  const props = item.properties;
  if (!props || typeof props !== "object") return { reason: "no-properties" };
  const missing = TRIGGER_PROPS.filter((k) => !(k in props));
  if (missing.length) return { reason: `missing-properties: ${missing.join(", ")}` };
  const bad = TRIGGER_PROPS.filter((k) => props[k] !== null && typeof props[k] !== "string");
  if (bad.length) return { reason: `unexpected-shape: ${bad.join(", ")}` };
  const str = (k: string) => String(props[k] ?? "").trim();
  const data: Record<string, string> = {
    "Company Name": str("Company Name"),
    [LAST_EDITED_FIELD]: String(item.last_edited_time),
  };
  const website = str("Website");
  if (website) data["Domain"] = website; // link field: leave untouched when empty
  for (const f of RICH_TEXT_PROPS) data[f] = str(f);
  // The Company ID comes from the `ID Text` formula when it is there; without
  // it the snapshot is incomplete and a create reads the page instead.
  const companyId = companyIdFromTrigger(props[ID_TEXT_PROP]);
  if (companyId) data["Notion Company ID"] = companyId;
  return {
    snap: {
      pageId: dashUuid(String(item.id)),
      archived: Boolean(item.archived || item.is_archived || item.in_trash),
      lastEdited: String(item.last_edited_time),
      data,
      complete: Boolean(companyId),
    },
  };
}

/**
 * The snapshot carried by the webhook itself, or the reason it can't be used.
 * Free: no Notion read. Falls back (reason set) when the payload is not a full
 * page object: the restore forward from notion-page-deleted-to-zapier-tables
 * sends only `{data: {id}}`, and an automation that stops including a property
 * must not blank that column.
 */
function snapshotFromPayload(raw: unknown, pageId: string): { snap?: PageSnapshot; reason?: string } {
  const page = raw && typeof raw === "object" ? (raw as any).data : undefined;
  if (!page || typeof page !== "object") return { reason: "no-page-object" };
  if (dashUuid(String(page.id ?? "")) !== pageId) return { reason: "page-id-mismatch" };
  if (!page.last_edited_time) return { reason: "no-last-edited-time" };
  const props = page.properties;
  if (!props || typeof props !== "object") return { reason: "no-properties" };
  const missing = REQUIRED_PROPS.filter((k) => !(k in props));
  if (missing.length) return { reason: `missing-properties: ${missing.join(", ")}` };
  // Shape check: a value in any other form would read as empty and blank the
  // column, so an unexpected shape falls back to Notion instead.
  const badShape = [
    Array.isArray(props["Company Name"]?.title) ? "" : "Company Name",
    props["ID"]?.type === "unique_id" ? "" : "ID",
    props["Website"]?.type === "url" ? "" : "Website",
    ...RICH_TEXT_PROPS.map((f) => (Array.isArray(props[f]?.rich_text) ? "" : f)),
  ].filter(Boolean);
  if (badShape.length) return { reason: `unexpected-shape: ${badShape.join(", ")}` };
  return { snap: snapshotFromPage(page) };
}

// Paid: one sdk.fetch through the Notion connection = 1 task. Used only when
// the payload can't be trusted, or two edits share a last_edited_time.
async function fetchPageSnapshot(pageId: string): Promise<PageSnapshot> {
  const res = await sdk.fetch(`${NOTION_API}/pages/${pageId}`, {
    connection: NOTION_CONNECTION,
    headers: { "Notion-Version": NOTION_VERSION },
  });
  if (!res.ok) {
    throw new Error(`Notion get page failed (${res.status}): ${await res.text()}`);
  }
  return snapshotFromPage(await res.json());
}

async function findRecords(pageId: string) {
  const res = await sdk.listTableRecords({
    table: TABLE_ID,
    keyMode: "names",
    filters: [{ fieldKey: KEY_FIELD, operator: "exact", value: pageId }],
    pageSize: 100,
  });
  // Keep deterministic winner: earliest ULID sorts first.
  return (res.data ?? []).slice().sort((a: any, b: any) => (a.id < b.id ? -1 : 1));
}

// Upsert the snapshot into the table with an optimistic-concurrency guard:
// only write when the snapshot's last_edited_time is >= the stored one, so an
// older event that lost a race can never overwrite a newer write. Returns what
// happened so the reconcile pass (and run output) can report it.
//
// `fromNotion` marks a snapshot read from Notion just now. A webhook snapshot
// is not: Notion's last_edited_time is minute-granular, so two edits in one
// minute carry the same timestamp and nothing says which is newer. A webhook
// snapshot that would change a row stamped with the same minute therefore
// writes nothing and returns "tie", and the caller settles it with a fetch.
async function upsertSnapshot(snap: PageSnapshot, fromNotion = false): Promise<string> {
  const existing = await findRecords(snap.pageId);

  if (snap.archived) {
    if (!existing.length) return "archived-noop";
    await sdk.deleteTableRecords({
      table: TABLE_ID,
      records: existing.map((r: any) => r.id),
    });
    return `archived-deleted-${existing.length}`;
  }

  if (!existing.length) {
    if (!snap.complete) return "needs-full-page"; // a new row gets every column
    await sdk.createTableRecords({
      table: TABLE_ID,
      keyMode: "names",
      records: [{ data: { [KEY_FIELD]: snap.pageId, ...snap.data } }],
    });
    // Re-query: if a concurrent run also created, every racer converges on the
    // earliest ULID as winner and deletes the rest (deletes are idempotent).
    const after = await findRecords(snap.pageId);
    if (after.length > 1) {
      await sdk.deleteTableRecords({
        table: TABLE_ID,
        records: after.slice(1).map((r: any) => r.id),
      });
      // Make sure the surviving record carries this snapshot (the winner may
      // have been written by the other racer with equally-current data, but a
      // guarded update is cheap and safe).
      const winner = await guardedUpdate(after[0], snap, fromNotion);
      return winner === "tie" ? "tie" : "created-deduped";
    }
    return "created";
  }

  // Existing record(s): dedupe strays, then guarded update of the winner.
  if (existing.length > 1) {
    await sdk.deleteTableRecords({
      table: TABLE_ID,
      records: existing.slice(1).map((r: any) => r.id),
    });
  }
  return guardedUpdate(existing[0], snap, fromNotion);
}

function recordMatches(record: any, snap: PageSnapshot): boolean {
  return Object.entries(snap.data).every(([k, v]) => {
    const cur = record.data?.[k];
    const curStr = cur && typeof cur === "object" ? String(cur.link ?? "") : String(cur ?? "");
    return curStr === v || curStr === `https://${v}` || curStr === `http://${v}`;
  });
}

/**
 * After the race window: re-read the row (free) and decide whether this run's
 * write still stands. Returns "fetch" when only Notion can settle it.
 * - row stamped newer than this snapshot: a later event won, fine.
 * - row stamped older: an older event landed after ours; re-apply ours.
 * - same stamp but different values: a same-minute edit; ask Notion.
 * - row gone: the page was trashed since (the delete Zap removed it); leave it.
 */
async function reconcileFromTable(snap: PageSnapshot): Promise<string> {
  const rows = await findRecords(snap.pageId);
  if (snap.archived) {
    if (!rows.length) return "in-sync";
    await sdk.deleteTableRecords({ table: TABLE_ID, records: rows.map((r: any) => r.id) });
    return `archived-deleted-${rows.length}`;
  }
  if (!rows.length) return "row-gone";
  const storedTs = String(rows[0].data?.[LAST_EDITED_FIELD] ?? "");
  if (rows.length === 1 && recordMatches(rows[0], snap)) return "in-sync";
  if (storedTs > snap.lastEdited) return "newer-present";
  if (storedTs === snap.lastEdited && rows.length === 1) return "fetch";
  return `reapplied-${await upsertSnapshot(snap)}`;
}

async function guardedUpdate(record: any, snap: PageSnapshot, fromNotion: boolean): Promise<string> {
  const storedTs = String(record.data?.[LAST_EDITED_FIELD] ?? "");
  if (storedTs && snap.lastEdited && snap.lastEdited < storedTs) {
    return "skipped-stale"; // a newer event already wrote; do not regress
  }
  // Skip no-op writes so idle webhooks don't touch edited_at. Link fields are
  // compared scheme-insensitively: Zapier Tables normalizes bare domains to
  // https://, so "acme.com" and a stored "https://acme.com" are the same value.
  const dirty = !recordMatches(record, snap);
  if (!dirty) return "unchanged";
  if (!fromNotion && storedTs && storedTs === snap.lastEdited) return "tie";
  await sdk.updateTableRecords({
    table: TABLE_ID,
    keyMode: "names",
    records: [{ id: record.id, data: snap.data }],
  });
  return "updated";
}

// --- Workflow ------------------------------------------------------------------
const workflow = defineDurable({
  name: "notion-companies-to-zapier-table",
  description:
    "Mirror a Notion Companies record into the company-ID Zapier Table, keyed on Notion Page ID. Reads the page from the Notion trigger item or webhook payload (0 tasks, creates included once the ID Text formula exists); reads Notion only for restores, incomplete payloads, or two edits in one minute. Guards updates on last_edited_time, dedupes racing creates, and reconciles against the table after a short delay.",
  inputSchema: InputSchema,
  run: async (ctx, rawInput) => {
    const norm = normalizeInput(rawInput);

    if (isEmptyPing(norm)) {
      console.log("empty payload — treating as a ping of the catch URL, not an event");
      return { skipped: "empty-payload" };
    }

    const pageId = dashUuid(extractPageId(norm));
    const previewOnly = Boolean(
      norm && typeof norm === "object" && (norm as any).previewOnly,
    );

    // 1. Take the page's state from the event itself (free). A database
    //    automation webhook carries it under `data` (but leaves out properties
    //    with property-level permissions, so it usually falls back); anything
    //    short of a usable page (the restore forward, a hand-run) falls back to
    //    a Notion read.
    //    A native Notion trigger item carries the page at the top level
    //    instead, with flattened property values.
    const fromWebhook = snapshotFromPayload(norm, pageId);
    const fromTrigger = fromWebhook.snap ? {} : snapshotFromTriggerItem(norm, pageId);
    let paidFetches = 0;
    let snap: PageSnapshot;
    let source: string;
    if (fromWebhook.snap) {
      snap = fromWebhook.snap;
      source = "webhook";
    } else if (fromTrigger.snap) {
      snap = fromTrigger.snap;
      source = "trigger";
    } else {
      const reason = `webhook: ${fromWebhook.reason}; trigger: ${fromTrigger.reason}`;
      console.log(`payload not usable (${reason}); reading the page from Notion`);
      snap = await ctx.step("fetch-notion-page", () => fetchPageSnapshot(pageId));
      paidFetches++;
      source = `notion (${reason})`;
    }
    const fromNotion = !fromWebhook.snap && !fromTrigger.snap;

    if (previewOnly) {
      return { previewOnly: true, source, snapshot: snap };
    }

    // 2. Guarded upsert (create / update / dedupe / archive-delete). Table
    //    calls are free.
    let outcome = await ctx.step("upsert-table-record", () => upsertSnapshot(snap, fromNotion));

    // 2a. A new row from a trigger item without the `ID Text` formula, so
    //     without the Company ID: read the page once so the row is complete.
    if (outcome === "needs-full-page") {
      const full = await ctx.step("fetch-notion-page-create", () => fetchPageSnapshot(pageId));
      paidFetches++;
      snap = full;
      outcome = `full-page-${await ctx.step("upsert-full-page", () => upsertSnapshot(full, true))}`;
    }

    // 2b. Same-minute edits: the webhook can't say which is newer, so read
    //     the page once and write what Notion has now.
    let written = snap;
    if (outcome === "tie") {
      const fresh = await ctx.step("fetch-notion-page-tie", () => fetchPageSnapshot(pageId));
      paidFetches++;
      written = fresh;
      outcome = await ctx.step("upsert-after-tie", () => upsertSnapshot(fresh, true));
      outcome = `tie-${outcome}`;
    }

    // 3. Reconcile: wait out the race window, then re-read the ROW (free) and
    //    re-apply this snapshot if an older event overwrote it. Only a
    //    same-minute conflict reads Notion.
    await ctx.wait("reconcile-delay", 20);
    let reconcile = await ctx.step("reconcile", () => reconcileFromTable(written));
    if (reconcile === "fetch") {
      const fresh = await ctx.step("fetch-notion-page-reconcile", () => fetchPageSnapshot(pageId));
      paidFetches++;
      reconcile = `fetched-${await ctx.step("upsert-after-reconcile", () => upsertSnapshot(fresh, true))}`;
    }

    return {
      pageId,
      company: snap.data["Company Name"],
      source,
      outcome,
      reconcile,
      paidFetches,
    };
  },
});

export default workflow;

