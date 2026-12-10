// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/sow-signed-to-deal-won
import { defineDurable, type DurableContext } from "@zapier/zapier-durable";
import { createZapierSdk } from "@zapier/zapier-sdk";
import { z } from "zod";

const sdk = createZapierSdk();

// --- Bindings ----------------------------------------------------------------
const NOTION_APP_KEY = "NotionCLIAPI";
const NOTION_CONNECTION = "notion_wf"; // work.flowers workspace connection
const NOTION_API = "https://api.notion.com/v1";
const NOTION_VERSION = "2026-12-01";

/**
 * The data source whose signed rows close a Deal, with its Deal relation name
 * and gate. "Agreement Pipeline" (TKT-1089) needs Status = Signed and
 * Counterparty type = Client, since it holds every kind of agreement. Its Notion
 * automation posts here. The legacy SOWs data source was removed at the TKT-1092
 * cutover (2026-12-04); a row posted from anywhere else skips as not-an-agreement.
 */
interface SourceRule {
  label: string;
  dealProp: string;
  requireStatus?: string;
  requireCategory?: string;
}
const SOURCES: Record<string, SourceRule> = {
  "42491b07-11ac-8198-b685-000bf23f6e17": {
    label: "Agreement",
    dealProp: "Deals",
    requireStatus: "Signed",
    requireCategory: "Client",
  },
};
/** "Deals" data source — where the win is recorded. */
const DEALS_DS = "21a91b07-11ac-808d-9657-000b1390d20b";
/** The deal's lifecycle end-state once its agreement is signed. Upstream,
 *  esignatures-status-to-notion sets "In signing" when the agreement goes out. */
const DEAL_WON_STATUS = "Closed Won";

const InputSchema = z.unknown();

/** `defineDurable`'s input generic is constrained to an object type, so the
 *  loose runtime shapes (wrapper keys, a double-encoded body) are handled by
 *  `normalizeInput` / `extractPageId` rather than by the type. */
type Input = Record<string, unknown>;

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

function firstString(...candidates: unknown[]): string {
  for (const c of candidates) {
    if (typeof c === "string" && c.trim() !== "") return c.trim();
  }
  return "";
}

function dashUuid(id: string): string {
  const hex = id.replace(/-/g, "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) return id;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function extractPageId(raw: unknown): string {
  const o = (raw ?? {}) as Record<string, any>;
  const body = (typeof o.body === "object" && o.body) || o;
  return dashUuid(
    firstString(
      body.data?.id,
      o.data?.id,
      body.page_id,
      o.page_id,
      body.entity?.id,
      o.entity?.id,
      body.id,
      o.id,
    ),
  );
}

/** What the gate needs from an agreement row, read from the trigger item or the page. */
interface AgreementSnapshot {
  archived: boolean;
  dataSourceId: string;
  status: string;
  category: string;
  dealIds: string[];
  title: string;
}

/** A flattened status/select value: a plain string, or the REST shape as a fallback. */
function optionName(v: unknown): string | undefined {
  if (v === null) return "";
  if (typeof v === "string") return v.trim();
  if (v && typeof v === "object") {
    const o = v as any;
    const name = o.name ?? o.status?.name ?? o.select?.name;
    if (typeof name === "string") return name.trim();
    if (o.status === null || o.select === null) return "";
  }
  return undefined;
}

/** A flattened relation: an array of page-id strings (or `{id}` objects). */
function relationIdsFromItem(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const ids: string[] = [];
  for (const r of v) {
    const id = typeof r === "string" ? r : typeof (r as any)?.id === "string" ? (r as any).id : undefined;
    if (id === undefined) return undefined;
    if (id.trim() !== "") ids.push(dashUuid(id.trim()));
  }
  return ids;
}

/**
 * The snapshot carried by the native Notion trigger item ("Updated Properties in
 * Data Source Item"), or the reason it can't be used. Free: no Notion read. Its
 * properties are flattened: status and select come as their option name,
 * relations as arrays of page ids (verified on the Companies triggers' runs,
 * 2026-11-17 to 2026-12-10). Anything else falls back to reading the page.
 */
function snapshotFromTriggerItem(raw: unknown, pageId: string): { snap?: AgreementSnapshot; reason?: string } {
  const item = raw && typeof raw === "object" ? (raw as any) : undefined;
  if (!item || item.object !== "page") return { reason: "not-a-trigger-item" };
  if (dashUuid(String(item.id ?? "")) !== pageId) return { reason: "page-id-mismatch" };
  const props = item.properties;
  if (!props || typeof props !== "object") return { reason: "no-properties" };
  const dataSourceId = dashUuid(firstString(item.parent?.data_source_id));
  const rule = SOURCES[dataSourceId];
  if (!rule) return { reason: "unknown-parent" };
  const status = optionName(props["Status"]);
  const category = optionName(props["Counterparty type"]);
  const dealIds = relationIdsFromItem(props[rule.dealProp]);
  const unread = [
    status === undefined ? "Status" : "",
    category === undefined ? "Counterparty type" : "",
    dealIds === undefined ? rule.dealProp : "",
  ].filter((k) => k !== "");
  if (unread.length) return { reason: `unexpected-shape: ${unread.join(", ")}` };
  return {
    snap: {
      archived: Boolean(item.archived || item.is_archived || item.in_trash),
      dataSourceId,
      status: status ?? "",
      category: category ?? "",
      dealIds: dealIds ?? [],
      title: firstString(props["Agreement Name"], item.title),
    },
  };
}

// --- Workflow ------------------------------------------------------------------
const workflow = defineDurable<Input, unknown>(
  "sow-signed-to-deal-won",
  async (ctx: DurableContext, rawInput: Input) => {
    const payload = normalizeInput(InputSchema.parse(rawInput));

    if (isEmptyPing(payload)) {
      console.log("empty payload — treating as a ping of the catch URL, not an event");
      return { skipped: "empty-payload" };
    }

    const sowPageId = extractPageId(payload);
    if (!sowPageId) {
      throw new Error(
        "No agreement page id in trigger payload: " + JSON.stringify(payload).slice(0, 300),
      );
    }

    // The native Notion trigger item carries the row's properties, so the gate
    // below costs nothing. Only a payload without them (a manual run with just
    // a page id) or with an unfamiliar shape pays for a page read.
    const fromTrigger = snapshotFromTriggerItem(payload, sowPageId);
    if (!fromTrigger.snap) {
      console.log(`trigger item not usable (${fromTrigger.reason}) — reading the page`);
    }
    const sow: AgreementSnapshot = fromTrigger.snap ?? (await ctx.step("fetch-sow-page", async () => {
      const res = await sdk.fetch(`${NOTION_API}/pages/${sowPageId}`, {
        connection: NOTION_CONNECTION,
        headers: { "Notion-Version": NOTION_VERSION },
      });
      if (!res.ok) {
        throw new Error(`Notion get page failed (${res.status}): ${await res.text()}`);
      }
      const p: any = await res.json();
      const props = p.properties ?? {};
      const dataSourceId = dashUuid(firstString(p.parent?.data_source_id));
      const dealProp = SOURCES[dataSourceId]?.dealProp ?? "Deal";
      return {
        archived: Boolean(p.archived || p.in_trash),
        dataSourceId,
        status: firstString(props["Status"]?.status?.name),
        category: firstString(props["Counterparty type"]?.select?.name),
        dealIds: ((props[dealProp]?.relation ?? []) as any[])
          .map((rel) => dashUuid(firstString(rel?.id)))
          .filter((s) => s !== ""),
        title: ((props["Agreement Name"]?.title ?? props["Name"]?.title ?? []) as any[])
          .map((t) => t?.plain_text ?? "")
          .join(""),
      };
    }));

    if (sow.archived) {
      console.log(`SOW ${sowPageId} is archived/trashed — skipping`);
      return { skipped: "sow-archived", sowPageId };
    }
    // Parent read off the trigger item or the page. An empty id is treated as
    // unknown, not as a pass.
    const rule = SOURCES[sow.dataSourceId];
    if (!rule) {
      console.log(
        `page ${sowPageId} belongs to data source ${sow.dataSourceId || "(unknown)"}, not Agreement Pipeline — skipping`,
      );
      return { skipped: "not-an-agreement", sowPageId, dataSourceId: sow.dataSourceId };
    }
    if (rule.requireStatus && sow.status !== rule.requireStatus) {
      console.log(`${rule.label} ${sowPageId} is "${sow.status}", not ${rule.requireStatus} — skipping`);
      return { skipped: "not-signed", sowPageId, status: sow.status };
    }
    if (rule.requireCategory && sow.category !== rule.requireCategory) {
      console.log(
        `${rule.label} ${sowPageId} has Counterparty type "${sow.category}", not ${rule.requireCategory} — skipping`,
      );
      return { skipped: "not-client", sowPageId, category: sow.category };
    }
    if (!sow.dealIds.length) {
      // Normal, not an error — not every SOW hangs off a deal (parity with the
      // classic Zap's "Related Deal Exists" filter).
      console.log(`${rule.label} ${sowPageId} has no Deal relation — nothing to mark won`);
      return { skipped: "no-deal-relation", sowPageId };
    }

    // One SOW, one deal — matching esignatures-send-for-signing, which advances
    // dealIds[0] to "In signing". Extra relations are surfaced, not written.
    const dealId = sow.dealIds[0];
    if (sow.dealIds.length > 1) {
      console.log(
        `SOW ${sowPageId} has ${sow.dealIds.length} Deal relations — updating only ${dealId}`,
      );
    }

    await ctx.step("mark-deal-won", async () =>
      sdk.runAction({
        appKey: NOTION_APP_KEY,
        actionType: "write",
        actionKey: "update_database_item",
        connection: NOTION_CONNECTION,
        inputs: {
          datasource: DEALS_DS,
          page: dealId,
          "properties|||Status|||status": DEAL_WON_STATUS,
        },
      }),
    );

    return {
      source: rule.label,
      read: fromTrigger.snap ? "trigger-item" : "page",
      sowPageId,
      sowTitle: sow.title,
      dealId,
      status: DEAL_WON_STATUS,
      extraDealIds: sow.dealIds.slice(1),
    };
  },
);

export default workflow;
