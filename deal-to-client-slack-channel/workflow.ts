// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/deal-to-client-slack-channel
import { defineDurable, type DurableContext } from "@zapier/zapier-durable";
import { createZapierSdk } from "@zapier/zapier-sdk";
import { z } from "zod";

const sdk = createZapierSdk();

// --- Bindings ----------------------------------------------------------------
// Connection aliases are resolved at run/publish time via --connections.
const NOTION_CONNECTION = "notion_wf"; // work.flowers workspace connection
const NOTION_API = "https://api.notion.com/v1";
const NOTION_VERSION = "2026-12-01";

const SLACK_APP_KEY = "SlackCLIAPI";
const SLACK_CONNECTION = "slack_wf";

const AI_APP_KEY = "AICLIAPI";
const AI_AUTHENTICATION = "0"; // Zapier's built-in AI credentials
const AI_MODEL = "standard/auto"; // 1x task cost; naming a channel needs no more

// [Table] Internal User IDs — Notion user id (f6) -> Slack user id (f3).
// Zapier Tables need no connection.
const USER_IDS_TABLE = "01JM3J9SG5X6S8GBSSC8AS28AT";

/** Dennis creates the channel through his own Slack connection, so inviting
 *  him would fail with already_in_channel. Skip the invite when he owns the
 *  deal. Value: Internal User IDs table, dennis@work.flowers -> f6. */
const DENNIS_NOTION_USER_ID = "121d872b-594c-810b-ba5a-000206eeef1e";

// --- Notion property names ----------------------------------------------------
const DEAL_TITLE_PROP = "Deal Name";
const DEAL_COMPANY_PROP = "Company";
const DEAL_OWNER_PROP = "Owner";
const DEAL_STATUS_PROP = "Status";
// Rollups on Deals over the linked Company, so the company page need not be read.
const DEAL_COMPANY_NAME_ROLLUP = "Company Name"; // Company's title
const DEAL_SLACK_CHANNEL_ROLLUP = "Slack Channel"; // Company's channel-URL formula

/** A channel is made only once a deal is past Lead and still open or won (the
 *  same gate as deal-to-client-drive-folder). Lead, Closed Lost and Declined
 *  skip before any paid call. */
const CHANNEL_STATUSES = new Set(["Engaged", "Proposal", "Negotiation", "In signing", "Closed Won"]);

/** [Table] Company IDs, the free mirror of Companies kept by
 *  notion-companies-to-zapier-table: a second, free duplicate-channel guard. */
const COMPANY_TABLE_ID = "01JM8PH8YM93A482M8BFZ6WKW6";
const COMPANY_TABLE_KEY_FIELD = "Notion Page ID";
const COMPANY_TABLE_SLACK_FIELD = "Slack Channel ID";

const COMPANY_SLACK_ID_PROP = "Slack Channel ID";
// "Slack Channel" on Companies is a FORMULA that renders the URL from
// Slack Channel ID, so the id write below is the only write needed.

// Prompt lives in deal-to-client-slack-channel-prompt.md (repo rule 6).
// Edit the markdown, then `node scripts/check-prompts.mjs --fix`.
const CHANNEL_NAME_PROMPT = `Generate a short Slack channel name for the company named in the input fields.

Rules:
1. Include the prefix "deal-" at the start.
2. Strip common company suffixes like Inc, LLC, Ltd, Corp, Co., Pte. Ltd., etc.
3. Use only lowercase letters and hyphens.
4. Keep the whole name under 20 characters.
5. Make it concise and memorable.`;

const OUTPUT_FIELDS = [
  {
    name: "Slack Channel Name",
    description:
      "The generated short, readable Slack channel name with 'deal-' prefix and common suffixes removed.",
    type: "text",
    isRequired: true,
  },
];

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

type Owner = { id: string; isBot: boolean };

/** Owner as REST gives it (`{people: [...]}`) or as a native item flattens it
 *  (a bare array of user objects). Null when unreadable. */
function ownersOf(prop: unknown): Owner[] | null {
  const people = Array.isArray(prop) ? prop : (prop as any)?.people;
  if (!Array.isArray(people)) return null;
  return people
    .filter((p: any) => firstString(p?.id))
    .map((p: any) => ({ id: dashUuid(firstString(p.id)), isBot: p?.type === "bot" || Boolean(p?.bot) }));
}

/** A relation as the REST API gives it, or as a native item flattens it (an
 *  array of id strings). Null when unreadable or truncated (`has_more`). */
function relationIdsOf(prop: unknown): string[] | null {
  if (Array.isArray(prop)) {
    if (!prop.every((x) => typeof x === "string")) return null;
    return prop.filter((x) => x).map(dashUuid);
  }
  if (!Array.isArray((prop as any)?.relation) || (prop as any)?.has_more === true) return null;
  return relationIds(prop);
}

/** Values of a REST-shaped rollup (`{rollup: {array: [...]}}`) or of a native
 *  trigger item's flattened one (a bare array). Null when neither. */
function rollupValues(prop: unknown): any[] | null {
  if (Array.isArray(prop)) return prop;
  const arr = (prop as any)?.rollup?.array;
  return Array.isArray(arr) ? arr : null;
}

/** The text of one rollup value: a title, a url, or a string formula. */
function rollupText(v: any): string {
  if (typeof v === "string") return v.trim();
  return (
    plainText(v?.title) ||
    firstString(v?.url).trim() ||
    firstString(v?.formula?.string).trim() ||
    plainText(v?.rich_text)
  );
}

/** First non-empty text across a rollup's values, or null if unreadable. */
function rollupFirstText(prop: unknown): string | null {
  const vals = rollupValues(prop);
  if (vals === null) return null;
  for (const v of vals) {
    const t = rollupText(v);
    if (t) return t;
  }
  return "";
}

/** Status as a native item flattens it ("Engaged") or as REST gives it. */
function statusName(v: unknown): string | null {
  if (typeof v === "string") return v;
  const name = (v as any)?.status?.name ?? (v as any)?.name;
  return typeof name === "string" ? name : null;
}

/** Title as a native item flattens it (a string) or as REST gives it. */
function titleText(v: unknown): string | null {
  if (typeof v === "string") return v.trim();
  return Array.isArray((v as any)?.title) ? plainText((v as any).title) : null;
}

/** Everything the workflow needs from the deal. The Company's name and channel
 *  come from the deal's rollups, so the company page is never read. */
export type DealSnapshot = {
  archived: boolean;
  dealName: string;
  status: string;
  companyIds: string[];
  owners: Owner[];
  companyName: string;
  /** The Company's "Slack Channel" URL; "" when it has none. */
  channelUrl: string;
};

/** Reads a deal page object, from any source. Null when a property the workflow
 *  needs is missing or unreadable: the caller then reads the page rather than
 *  take "missing" as "empty". A Notion automation webhook leaves out
 *  permission-restricted properties (the Slack Channel rollup is one); native
 *  trigger items and the REST API include them. */
export function snapshotOfPage(page: any, dealPageId: string): DealSnapshot | null {
  if (!page || typeof page !== "object" || page.object !== "page") return null;
  if (dashUuid(firstString(page.id)) !== dealPageId) return null;
  const props = page.properties;
  if (!props || typeof props !== "object") return null;
  const dealName = titleText(props[DEAL_TITLE_PROP]);
  const status = statusName(props[DEAL_STATUS_PROP]);
  const companyIds = relationIdsOf(props[DEAL_COMPANY_PROP]);
  const owners = ownersOf(props[DEAL_OWNER_PROP]);
  const companyName = rollupFirstText(props[DEAL_COMPANY_NAME_ROLLUP]);
  const channelUrl = rollupFirstText(props[DEAL_SLACK_CHANNEL_ROLLUP]);
  if (dealName === null || status === null || companyIds === null || owners === null) return null;
  if (companyName === null || channelUrl === null) return null;
  return {
    archived: Boolean(page.archived || page.is_archived || page.in_trash),
    dealName,
    status,
    companyIds,
    owners,
    companyName,
    channelUrl,
  };
}

/** The deal as the trigger delivered it: a native Notion trigger item (the page
 *  itself, flattened properties) or a Deals automation/button webhook
 *  (`{data: page}`, REST-shaped). Null for anything else (a bare id). */
export function snapshotFromTrigger(payload: unknown, dealPageId: string): DealSnapshot | null {
  const o = payload as any;
  if (!o || typeof o !== "object") return null;
  if (o.object === "page" && !o.data) return snapshotOfPage(o, dealPageId);
  return snapshotOfPage(o.data, dealPageId);
}

/** Pull the Notion page id out of whatever the trigger delivered. */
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
 * of the catch URL. Pasting the URL into a Notion automation, hitting "test",
 * or curling it all deliver a body like `{"querystring":{}}`. Those are pings,
 * not events. A payload that DOES carry content but no page id still throws,
 * loudly — that is a real event whose shape we failed to understand.
 */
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

/** First item of a runAction result ({ data: [...] } or a bare array). */
function firstResult(res: unknown): any {
  const rows = (res as any)?.data;
  if (Array.isArray(rows)) return rows[0];
  return Array.isArray(res) ? (res as any[])[0] : res;
}

/** First row of a Tables search result, or null. `find_record` returns
 *  `{ data: [] }` on a miss — not a row of nulls. Hits wrap the row as
 *  `{ new, old, ... }`; searches carry it under `old`. */
function firstTableRow(res: unknown): Record<string, any> | null {
  const rows = (res as any)?.data;
  if (!Array.isArray(rows) || rows.length === 0) return null;
  return (rows[0]?.old ?? rows[0]?.new ?? rows[0]) as Record<string, any>;
}

/** Slack channel id out of the new_channel result ({ channel: { id } }). */
function extractChannelId(res: unknown): string {
  const row = firstResult(res);
  return firstString(row?.channel?.id) || firstString(row?.id);
}

// --- Workflow -----------------------------------------------------------------

const workflow = defineDurable<Input, unknown>(
  "deal-to-client-slack-channel",
  async (ctx: DurableContext, rawInput: Input) => {
    const payload = normalizeInput(InputSchema.parse(rawInput));

    if (isEmptyPing(payload)) {
      console.log("empty payload — treating as a ping of the catch URL, not an event");
      return { skipped: "empty-payload" } satisfies Outcome;
    }

    const dealPageId = extractPageId(payload);

    // 1. The deal as the trigger delivered it (free). Only a payload that
    //    doesn't carry every property used here (a bare page id for a hand
    //    replay, a webhook without the restricted Slack Channel rollup) costs
    //    one deal-page read.
    let deal = snapshotFromTrigger(payload, dealPageId);
    const source = deal ? "trigger" : "notion";
    if (!deal) {
      const page = await ctx.step("fetch-deal-page", async () => {
        const res = await sdk.fetch(`${NOTION_API}/pages/${dealPageId}`, {
          connection: NOTION_CONNECTION,
          headers: { "Notion-Version": NOTION_VERSION },
        });
        if (!res.ok) {
          throw new Error(`Notion get deal ${dealPageId} failed (${res.status}): ${await res.text()}`);
        }
        return res.json();
      });
      deal = snapshotOfPage(page, dealPageId);
      if (!deal) {
        throw new Error(
          `Deal ${dealPageId} is missing a property this Zap reads (${DEAL_TITLE_PROP}, ${DEAL_STATUS_PROP}, ` +
            `${DEAL_COMPANY_PROP}, ${DEAL_OWNER_PROP}, ${DEAL_COMPANY_NAME_ROLLUP}, ${DEAL_SLACK_CHANNEL_ROLLUP}) ` +
            `or has it in a shape it can't read.`,
        );
      }
    }
    console.log(`deal ${dealPageId} (${deal.status}) read from the ${source}`);
    const dealName = deal.dealName;

    if (deal.archived) {
      return { skipped: "deal-page-archived", dealPageId } satisfies Outcome;
    }

    // 2. Only deals past Lead that are still open or won get a channel. The
    //    native trigger fires on every Status change, so most runs end here.
    if (!CHANNEL_STATUSES.has(deal.status)) {
      return { skipped: "status-not-eligible", status: deal.status, dealPageId, deal: dealName } satisfies Outcome;
    }

    const companyId = deal.companyIds[0] ?? null;
    if (!companyId) {
      return { skipped: "deal-has-no-company", dealPageId, deal: dealName } satisfies Outcome;
    }
    const companyName = deal.companyName;

    // 3. Idempotence guards, both free: the deal's rollup of the Company's
    //    channel URL, then [Table] Company IDs (the mirror of the Company's
    //    Slack Channel ID), which covers a rollup snapshot taken just before
    //    another run's write-back (a Status and a Company edit seconds apart).
    if (deal.channelUrl) {
      return {
        skipped: "channel-already-exists",
        companyId,
        company: companyName,
        slackChannel: deal.channelUrl,
      } satisfies Outcome;
    }

    const mirroredChannelId = await ctx.step("check-company-table", async () => {
      const res = await sdk.listTableRecords({
        table: COMPANY_TABLE_ID,
        keyMode: "names",
        filters: [{ fieldKey: COMPANY_TABLE_KEY_FIELD, operator: "exact", value: companyId }],
        pageSize: 10,
      });
      for (const row of (res as any)?.data ?? []) {
        const id = firstString(row?.data?.[COMPANY_TABLE_SLACK_FIELD] ?? row?.[COMPANY_TABLE_SLACK_FIELD]).trim();
        if (id) return id;
      }
      return "";
    });
    if (mirroredChannelId) {
      return {
        skipped: "channel-already-exists",
        companyId,
        company: companyName,
        slackChannelId: mirroredChannelId,
        guard: "company-table",
      } satisfies Outcome;
    }

    if (!companyName) {
      return { skipped: "company-has-no-name", companyId } satisfies Outcome;
    }

    // 4. Resolve who to invite BEFORE anything is created, so a missing
    //    Notion -> Slack mapping (a config gap) fails with no channel to
    //    reconcile by hand (ZAP-72). The Table lookup is free.
    const owner = deal.owners[0] ?? null;
    let inviteSlackUserId = "";
    let invite: string;
    if (!owner) {
      invite = "skipped-no-owner";
    } else if (owner.isBot) {
      invite = "skipped-owner-is-bot";
    } else if (owner.id === DENNIS_NOTION_USER_ID) {
      invite = "skipped-owner-is-dennis";
    } else {
      const ownerRow = await ctx.step("find-owner-slack-id", async () =>
        sdk.runAction({
          appKey: "TableCLIAPI",
          actionType: "search",
          actionKey: "find_record",
          inputs: {
            table_id: USER_IDS_TABLE,
            filter_count: "1",
            use_stored_order: false,
            field_data_key: "data__f6",
            operator: "exact",
            lookup_value: owner.id,
          },
        }),
      );
      const row = firstTableRow(ownerRow);
      inviteSlackUserId = firstString(row?.data?.f3) || firstString(row?.data?.["Slack User ID"]);
      if (!inviteSlackUserId) {
        throw new Error(
          `Deal owner ${owner.id} has no Slack User ID in [Table] Internal User IDs (${USER_IDS_TABLE}). ` +
            `No channel was created. Add the mapping and replay.`,
        );
      }
      invite = `invited-${inviteSlackUserId}`;
    }

    // 5. Let the model shorten the name; deterministically enforce the rules
    //    afterwards so a sloppy completion can't produce an invalid channel.
    const completion = await ctx.step("generate-channel-name", async () =>
      sdk.runAction({
        appKey: AI_APP_KEY,
        actionType: "write",
        actionKey: "get_completion",
        inputs: {
          provider_id: "",
          authentication_id: AI_AUTHENTICATION,
          model_id: AI_MODEL,
          isOutputArray: false,
          instructions: CHANNEL_NAME_PROMPT,
          inputFields: { "Company Name": companyName },
          outputFields: OUTPUT_FIELDS,
        },
      }),
    );

    const aiName = firstString(
      (firstResult(completion)?.result ?? firstResult(completion) ?? {})["Slack Channel Name"],
    );
    const channelName = normalizeChannelName(aiName || companyName);

    // 6. Create the channel. Slack rejects a duplicate name with
    //    name_taken — loud is right, since both guards said we have no
    //    channel on record for this company.
    const created = await ctx.step("create-slack-channel", async () =>
      sdk.runAction({
        appKey: SLACK_APP_KEY,
        actionType: "write",
        actionKey: "new_channel",
        connection: SLACK_CONNECTION,
        inputs: { name: channelName },
      }),
    );

    const channelId = extractChannelId(created);
    if (!channelId) {
      throw new Error(
        `Created a Slack channel for "${companyName}" but could not read a channel id out of the ` +
          `result: ${JSON.stringify(firstResult(created)).slice(0, 300)}`,
      );
    }

    // 7. Write the id back so the guards have teeth on the next run. The
    //    "Slack Channel" formula renders the URL from it (and the deal's
    //    rollup with it), and notion-companies-to-zapier-table mirrors it
    //    into [Table] Company IDs.
    await ctx.step("write-channel-id-to-notion", async () => {
      const res = await sdk.fetch(`${NOTION_API}/pages/${companyId}`, {
        connection: NOTION_CONNECTION,
        method: "PATCH",
        headers: { "Notion-Version": NOTION_VERSION, "Content-Type": "application/json" },
        body: JSON.stringify({
          properties: {
            [COMPANY_SLACK_ID_PROP]: { rich_text: [{ text: { content: channelId } }] },
          },
        }),
      });
      if (!res.ok) {
        throw new Error(
          `Notion write-back of ${COMPANY_SLACK_ID_PROP} to ${companyId} failed (${res.status}): ${await res.text()}`,
        );
      }
      return res.json();
    });

    // 8. Invite the deal owner, resolved in step 4.
    if (inviteSlackUserId) {
      await ctx.step("invite-owner-to-channel", async () =>
        sdk.runAction({
          appKey: SLACK_APP_KEY,
          actionType: "write",
          actionKey: "channels_invite_v2",
          connection: SLACK_CONNECTION,
          inputs: { channel: channelId, users: [inviteSlackUserId] },
        }),
      );
    }

    console.log(
      `created Slack channel #${channelName} (${channelId}) for "${companyName}" from deal "${dealName}" — invite: ${invite}`,
    );

    return {
      created: true,
      companyId,
      company: companyName,
      dealPageId,
      deal: dealName,
      channelName,
      channelId,
      invite,
    } satisfies Outcome;
  },
);

/** Enforce the channel-name rules no matter what the model returned:
 *  lowercase, hyphens only, `deal-` prefix, under 20 characters. */
function normalizeChannelName(name: string): string {
  let n = name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  if (!n.startsWith("deal-")) n = `deal-${n.replace(/^deal-?/, "")}`;
  if (n.length > 20) n = n.slice(0, 20).replace(/-$/, "");
  return n;
}

export default workflow;
