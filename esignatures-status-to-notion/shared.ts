// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/esignatures-status-to-notion
//
// Shared implementation behind TWO durables:
//   - `esignatures-contract-sent-to-notion`   (workflow.sent.ts)
//   - `esignatures-contract-signed-to-notion` (workflow.signed.ts)
//
// Both replace a classic Zap of the same shape: eSignatures fires, we look the
// contract id up in the mapping Table to find which Agreement Pipeline row it
// belongs to, and move that row's status on. The two differ only in which
// trigger they listen to and which status they set.
//
// Agreement Pipeline is the only agreement database since the TKT-1092 cutover
// (2026-12-04): the SOW, Project Addendum and NDA branches, and with them the
// executed-PDF filing those databases needed, were removed. Nothing downloads
// the PDF here: the Gmail Zap -> Drive intake Zap -> Agreement File Analyzer
// chain files it on the Signed Agreement Register, and a second copy would
// create a second register row.
// Each entry file calls defineDurable itself, with a string-literal name, and
// hands its body to runStatusSync here. The publish-time analyzer only looks
// for defineDurable in /workflow.ts: a factory in this file publishes as
// `missing-define-durable` (probed 2026-09-28).
import { createZapierSdk } from "@zapier/zapier-sdk";

export const sdk = createZapierSdk();

// --- Bindings --------------------------------------------------------------
export const NOTION_CONNECTION = "notion_wf";

export const NOTION_API = "https://api.notion.com/v1";
export const NOTION_VERSION = "2026-12-01";

/**
 * "eSignatures Mapping" Zapier Table — written by the send-for-signing Zaps
 * (`agreement-send-for-signing` writes "Agreement" rows for Agreement Pipeline,
 * TKT-1088), and here only to backfill a row found by contract URL. Fields by
 * name: "Page ID", "Contract ID", "Agreement Type" (labeled_string: "SOW" |
 * "Project Addendum" | "NDA" | "Agreement"; only the first two are listed
 * choices, but the field stores any value). Tables auth is automatic.
 */
export const ESIGN_TABLE = "01KHZEP4FA560E9GMTGTBR1E2N";
export const T_PAGE_ID = "Page ID";
export const T_CONTRACT_ID = "Contract ID";
export const T_AGREEMENT_TYPE = "Agreement Type";

// --- Agreement Pipeline configuration --------------------------------------

/**
 * Labels the mapping Table's "Agreement Type" may hold. Only "Agreement" is
 * written now (by `agreement-send-for-signing`); the other three come from the
 * retired send Zaps. Page ids survive a move between databases, so those rows'
 * records were moved into Agreement Pipeline at migration and are handled as
 * pipeline rows. The label is kept only for the run output.
 */
type MappedType = "SOW" | "Project Addendum" | "NDA" | "Agreement";
const MAPPED_TYPES = new Set<string>(["SOW", "Project Addendum", "NDA", "Agreement"]);

/** Agreement Pipeline (TKT-1085/TKT-1089): every agreement we draft, AGR ids. */
const PIPELINE = {
  datasource: "42491b07-11ac-8198-b685-000bf23f6e17", // "Agreement Pipeline"
  /** URL property holding the eSignatures contract link (see findPagesByContractUrl). */
  urlProp: "eSignatures contract",
  sentStatus: "Sent for signature",
  signedStatus: "Signed",
  sentDateProp: "Sent date",
  signedDateProp: "Signed date",
  /**
   * On SEND, the row's linked Deal moves to "In signing", for Client
   * agreements only (Counterparty type = Client).
   */
  dealOnSent: { relationProp: "Deals", requireCategory: "Client" },
};

/**
 * On SEND, a Client pipeline row's linked Deal moves to "In signing". This used to happen in esignatures-send-for-signing when the
 * draft was created, which was too early: a draft is often exported as a PDF
 * for client review long before it is sent. Moved here 2026-11-25.
 */
const DEAL_IN_SIGNING = "In signing";

/** Singapore has no DST, so "today" is a fixed +8h offset from UTC. */
const SGT_OFFSET_MS = 8 * 3600 * 1000;

export type Phase = "sent" | "signed";

const PHASE_NAMES: Record<Phase, string> = {
  sent: "esignatures-contract-sent-to-notion",
  signed: "esignatures-contract-signed-to-notion",
};

// --- Pure helpers ----------------------------------------------------------

/** `YYYY-MM-DD` for a UTC epoch-ms value — integer maths, no Date. */
export function isoDateFromEpochMs(ms: number): string {
  let z = Math.floor(ms / 86400000) + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365,
  );
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  const y = yoe + era * 400 + (m <= 2 ? 1 : 0);
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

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

export function firstString(...vals: unknown[]): string {
  for (const v of vals) {
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return "";
}

export function firstResult(res: any): any {
  if (!res) return null;
  if (Array.isArray(res)) return res[0] ?? null;
  if (Array.isArray(res.data)) return res.data[0] ?? null;
  return res.data ?? res;
}

export function dashUuid(id: string): string {
  const hex = (id || "").replace(/-/g, "").toLowerCase();
  if (hex.length !== 32) return (id || "").trim();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function isEmptyPing(raw: unknown): boolean {
  if (raw === null || raw === undefined || raw === "") return true;
  if (typeof raw !== "object") return false;
  const WRAPPER_KEYS = new Set(["querystring", "headers", "params", "body", "query"]);
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!WRAPPER_KEYS.has(key)) return false;
    if (value === null || value === undefined || value === "") continue;
    if (typeof value === "object" && Object.keys(value as object).length === 0) continue;
    return false;
  }
  return true;
}

/**
 * The contract id, wherever this trigger put it.
 *
 * The two triggers disagree: `contract_sent_to_signer` nests the contract
 * (`.contract.id`), while `contract_signed` delivers it flat (`.id`). Reading
 * both paths rather than branching on phase means neither deployment can be
 * broken by that asymmetry, and a hand-built replay payload works either way.
 */
export function extractContractId(raw: unknown): string {
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  const o = (raw ?? {}) as Record<string, any>;
  const id = firstString(
    o.contract?.id,
    o.data?.contract?.id,
    o.contract_id,
    o.id,
    o.data?.id,
  );
  if (!id) {
    throw new Error(
      `Could not find an eSignatures contract id in the payload: ${JSON.stringify(raw).slice(0, 400)}`,
    );
  }
  return id;
}

function readMappedType(row: any): MappedType | null {
  const cell = (row?.data ?? {})[T_AGREEMENT_TYPE];
  // labeled_string cells arrive as { value, label }; tolerate a bare string too.
  const raw = firstString(typeof cell === "string" ? cell : cell?.value, cell?.label);
  return MAPPED_TYPES.has(raw) ? (raw as MappedType) : null;
}

// --- Fallback lookup -------------------------------------------------------

/**
 * Agreement Pipeline rows whose contract URL property contains this contract id.
 *
 * The fallback for a Table miss. A contract created outside the send-for-signing
 * flows (in the eSignatures UI, or by the Zapier "Create Contract" action) has
 * no mapping row, but if its link was pasted into the record, the id is in that
 * URL: eSignatures puts it in the path of both the `/contracts/<id>` and the
 * `/draft_contracts/<id>/edit` forms. Contract ids are UUIDs, so a substring
 * match cannot hit a different contract.
 *
 * Throws on a failed query: a broken lookup must not read as "not ours".
 */
async function findPagesByContractUrl(contractId: string): Promise<string[]> {
  // Only the page id is used, so only the title comes back.
  const res = await sdk.fetch(`${NOTION_API}/data_sources/${PIPELINE.datasource}/query?filter_properties=title`, {
    connection: NOTION_CONNECTION,
    method: "POST",
    headers: { "Notion-Version": NOTION_VERSION, "Content-Type": "application/json" },
    body: JSON.stringify({
      page_size: 10,
      filter: { property: PIPELINE.urlProp, url: { contains: contractId } },
    }),
  });
  const body: any = await res.json();
  if (!res.ok) {
    throw new Error(
      `Notion query of Agreement Pipeline failed (${res.status}): ${JSON.stringify(body).slice(0, 300)}`,
    );
  }
  return (body?.results ?? []).map((page: any) => dashUuid(String(page.id)));
}

// --- Workflow body ---------------------------------------------------------

/** The whole workflow body, run by each entry file's defineDurable. */
export async function runStatusSync(ctx: any, phase: Phase, rawInput: unknown) {
  const name = PHASE_NAMES[phase];
  const payload = normalizeInput(rawInput);

  if (isEmptyPing(payload)) {
    console.log("empty payload — treating as a ping, not an event");
    return { skipped: "empty-payload" };
  }

  const contractId = extractContractId(payload);

  // 1. Which Notion record does this contract belong to? A contract created
  //    outside the send-for-signing flows has no row here, so a miss falls back
  //    to the records' contract URLs (1b). Missing from both is a SKIP, not an
  //    error. The classic Zap's search was configured to fail on a miss, which
  //    turned every unrelated contract into an alert.
  const row = await ctx.step("table-find-by-contract-id", async () => {
    const found = await sdk.listTableRecords({
      table: ESIGN_TABLE,
      keyMode: "names",
      filters: [{ fieldKey: T_CONTRACT_ID, operator: "exact", value: contractId }],
      pageSize: 10,
    });
    const rows = ((found as any)?.data ?? []) as any[];
    rows.sort((a, b) => String(a?.id ?? "").localeCompare(String(b?.id ?? "")));
    return rows[0] ?? null;
  });

  let pageId: string;
  let mappedType: MappedType;
  let tableRowId: string;
  let resolvedVia: "table" | "notion-url";

  if (row) {
    pageId = dashUuid(firstString((row.data ?? {})[T_PAGE_ID]));
    if (!pageId) {
      console.log(`mapping row ${row.id} has no Page ID — nothing to update`);
      return { skipped: "row-has-no-page-id", contractId, tableRowId: row.id };
    }

    const fromRow = readMappedType(row);
    if (!fromRow) {
      const raw = JSON.stringify((row.data ?? {})[T_AGREEMENT_TYPE]);
      console.log(`mapping row ${row.id} has an unrecognised Agreement Type: ${raw}`);
      return { skipped: "unknown-agreement-type", contractId, agreementTypeRaw: raw };
    }
    mappedType = fromRow;
    tableRowId = String(row.id);
    resolvedVia = "table";
  } else {
    // 1b. No row: the contract was created outside the send-for-signing flows.
    //     Look for a pipeline row whose contract URL property carries its id.
    //     Still nothing means it is genuinely not ours, which stays a skip.
    const matches: string[] = await ctx.step("notion-find-by-contract-url", async () =>
      findPagesByContractUrl(contractId),
    );
    if (!matches.length) {
      console.log(`no mapping row or contract URL for ${contractId} — not one of ours, skipping`);
      return { skipped: "no-mapping-row", contractId };
    }
    if (matches.length > 1) {
      // Two records claiming one contract is a data problem; guessing would
      // move the wrong record's status. Fail loudly instead.
      throw new Error(
        `Contract ${contractId} has no mapping row and its URL is on ${matches.length} records: ` +
          matches.join(", "),
      );
    }
    pageId = matches[0]!;
    mappedType = "Agreement";

    // Backfill the mapping row so later events for this contract (and any
    // replay) resolve from the Table. Find-then-create inside the step, so a
    // retry after a create that landed reuses that row instead of adding one.
    tableRowId = await ctx.step("table-backfill-mapping-row", async () => {
      const found = await sdk.listTableRecords({
        table: ESIGN_TABLE,
        keyMode: "names",
        filters: [{ fieldKey: T_CONTRACT_ID, operator: "exact", value: contractId }],
        pageSize: 10,
      });
      const existing = firstString(firstResult(found)?.id);
      if (existing) return existing;
      const created = await sdk.createTableRecords({
        table: ESIGN_TABLE,
        keyMode: "names",
        records: [
          {
            data: {
              [T_PAGE_ID]: pageId,
              [T_CONTRACT_ID]: contractId,
              // labeled_string cells take { value, label }.
              [T_AGREEMENT_TYPE]: { value: mappedType, label: mappedType },
            },
          },
        ],
      });
      const newId = firstString(firstResult(created)?.id);
      if (!newId) throw new Error("Zapier Table create returned no record id");
      return newId;
    });
    resolvedVia = "notion-url";
    console.log(`contract ${contractId} resolved from its Agreement Pipeline contract URL; mapping row ${tableRowId} backfilled`);
  }
  // 1c. Read the record itself. It must live in Agreement Pipeline: page ids
  //     survive a move between databases, so a mapping row labelled SOW, NDA
  //     or Project Addendum points at a row that was moved into the pipeline at
  //     migration. A record anywhere else (a retired database, the trash) is a
  //     real event we can no longer place, so it throws rather than skipping.
  //     The same read supplies the Deal relation and Counterparty type for 2b.
  const page = await ctx.step("read-page", async () => {
    const res = await sdk.fetch(`${NOTION_API}/pages/${pageId}`, {
      connection: NOTION_CONNECTION,
      headers: { "Notion-Version": NOTION_VERSION },
    });
    if (!res.ok) {
      throw new Error(`Notion get page ${pageId} failed (${res.status}): ${await res.text()}`);
    }
    const p: any = await res.json();
    const props = p?.properties ?? {};
    const relations: Record<string, string[]> = {};
    for (const [key, val] of Object.entries(props) as [string, any][]) {
      if (val?.type === "relation" && Array.isArray(val.relation)) {
        relations[key] = val.relation.map((r: any) => dashUuid(firstString(r?.id))).filter(Boolean);
      }
    }
    return {
      dataSourceId: dashUuid(firstString(p?.parent?.data_source_id)),
      inTrash: p?.in_trash === true,
      category: firstString(props?.["Counterparty type"]?.select?.name),
      relations,
    };
  });
  if (page.dataSourceId !== PIPELINE.datasource || page.inTrash) {
    throw new Error(
      `Contract ${contractId} maps to page ${pageId} (${mappedType}), which is ` +
        (page.inTrash ? "in the trash" : `in data source ${page.dataSourceId || "(unknown)"}`) +
        ", not Agreement Pipeline. Move the row into the pipeline or fix the mapping row, then replay.",
    );
  }

  const status = phase === "sent" ? PIPELINE.sentStatus : PIPELINE.signedStatus;

  // 2. Move the status on and stamp the date. Raw REST rather than
  //    update_database_item: the action's schema cache lags schema changes,
  //    and a replayed PATCH of properties lands in the same state.
  const dateProp = phase === "sent" ? PIPELINE.sentDateProp : PIPELINE.signedDateProp;
  const today = await ctx.step("today-sgt", async () => isoDateFromEpochMs(Date.now() + SGT_OFFSET_MS));
  await ctx.step("update-status", async () => {
    const properties: Record<string, unknown> = {
      Status: { status: { name: status } },
      [dateProp]: { date: { start: today } },
    };
    const res = await sdk.fetch(`${NOTION_API}/pages/${pageId}`, {
      connection: NOTION_CONNECTION,
      method: "PATCH",
      headers: { "Notion-Version": NOTION_VERSION, "Content-Type": "application/json" },
      body: JSON.stringify({ properties }),
    });
    if (!res.ok) {
      throw new Error(`Notion update page ${pageId} failed (${res.status}): ${await res.text()}`);
    }
    return { ok: true };
  });

  // 2b. Sent: advance the linked Deal of a Client row. No Deal, or another
  //     Counterparty type, is a normal skip. A replayed PATCH of a property
  //     lands in the same state.
  let dealUpdated: string | null = null;
  let dealSkipped: string | null = null;
  if (phase === "sent") {
    const rule = PIPELINE.dealOnSent;
    const dealId = (page.relations[rule.relationProp] ?? [])[0] ?? "";
    if (page.category !== rule.requireCategory) {
      dealSkipped = `category-${page.category || "empty"}`;
    } else if (!dealId) {
      dealSkipped = "no-deal";
    } else {
      await ctx.step("update-deal-in-signing", async () => {
        const res = await sdk.fetch(`${NOTION_API}/pages/${dealId}`, {
          connection: NOTION_CONNECTION,
          method: "PATCH",
          headers: { "Notion-Version": NOTION_VERSION, "Content-Type": "application/json" },
          body: JSON.stringify({ properties: { Status: { status: { name: DEAL_IN_SIGNING } } } }),
        });
        if (!res.ok) {
          throw new Error(`Notion update deal ${dealId} failed (${res.status}): ${await res.text()}`);
        }
        return { ok: true };
      });
      dealUpdated = dealId;
    }
  }

  // 3. No PDF step: the executed copy reaches the register through the Gmail
  //    chain (see the header).
  console.log(`${name}: contract ${contractId} -> Agreement Pipeline ${pageId} status "${status}"`);

  return {
    contractId,
    agreementType: "Agreement",
    pageId,
    status,
    tableRowId,
    resolvedVia,
    ...(mappedType !== "Agreement" ? { mappedType } : {}),
    ...(phase === "sent" ? { dealUpdated, dealSkipped } : {}),
    dateProperty: dateProp,
    date: today,
    ...(phase === "signed" ? { pdfFiled: false, pdfSkipped: "pdf-filed-by-gmail-chain" } : {}),
  };
}
