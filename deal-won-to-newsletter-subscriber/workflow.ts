// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/deal-won-to-newsletter-subscriber
import { defineDurable } from "@zapier/zapier-durable";
import { createZapierSdk } from "@zapier/zapier-sdk";
import { z } from "zod";

const sdk = createZapierSdk();

const NOTION_CONNECTION = "notion_wf";
const NOTION_API = "https://api.notion.com/v1";
const NOTION_VERSION = "2026-12-01";

const BUTTONDOWN_APP_KEY = "ButtondownCLIAPI";
const BUTTONDOWN_CONNECTION = "buttondown_wf";

// Rollup on the Deals data source that pulls the linked Contact's email through.
const DEAL_CONTACT_EMAIL_PROP = "Contact Email";
const DEAL_STATUS_PROP = "Status";
const WON_STATUS = "Closed Won";

const InputSchema = z.unknown();

/** `defineDurable`'s input generic is constrained to an object type; the loose
 *  runtime shapes (a bare page id, a double-encoded body) are handled by
 *  `normalizeInput` / `extractPageId` rather than by the type. */
type Input = Record<string, unknown>;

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

/**
 * Pull the Notion page id out of whatever the trigger delivered.
 *
 * A Notion database automation posts `{ data: { id, properties, ... } }`;
 * `run-durable` / `trigger-workflow` take a bare id or `{ pageId }` so a run
 * can be replayed by hand.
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
    throw new Error(
      `Could not find a Notion page id in the payload: ${JSON.stringify(raw).slice(0, 400)}`,
    );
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
 * them means a Zapier error alert every time someone touches the URL.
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

/** Every distinct address a REST-shaped rollup property carries, lowercased.
 *  Null when the value is not a rollup array at all, so a caller can tell
 *  "no contact email" from "a shape we don't understand". */
function rollupEmails(prop: unknown): string[] | null {
  const rollup = (prop as any)?.rollup;
  if (!rollup || !Array.isArray(rollup.array)) return null;
  const seen = new Set<string>();
  for (const entry of rollup.array) {
    // A `show_original` rollup over an email property yields {type:"email", email}.
    // Some configurations surface the value as a rich_text run instead.
    const raw =
      firstString(entry?.email) ||
      firstString(entry?.rich_text?.[0]?.plain_text) ||
      firstString(entry?.title?.[0]?.plain_text);
    const email = raw.trim().toLowerCase();
    if (email) seen.add(email);
  }
  return [...seen];
}

/** The same rollup as a native Notion trigger item carries it: flattened to
 *  plain values. Accepts an array of strings (or of `{email}` objects) and a
 *  comma-joined string. Null on anything else, which makes the caller read the
 *  page rather than guess: a value misread as empty would skip a real lead. */
function flatEmails(v: unknown): string[] | null {
  let parts: unknown[];
  if (Array.isArray(v)) parts = v;
  else if (typeof v === "string") parts = v.split(",");
  else return null;
  const seen = new Set<string>();
  for (const part of parts) {
    const raw = typeof part === "string" ? part : firstString((part as any)?.email);
    if (typeof part !== "string" && !raw) return null;
    const email = raw.trim().toLowerCase();
    if (!email) continue;
    if (!email.includes("@")) return null;
    seen.add(email);
  }
  return [...seen];
}

/** A status value as the native trigger flattens it (`"Closed Won"`), or as
 *  the REST API returns it (`{status: {name}}`). Null when unreadable. */
function statusName(v: unknown): string | null {
  if (typeof v === "string") return v;
  const name = (v as any)?.status?.name ?? (v as any)?.name;
  return typeof name === "string" ? name : null;
}

type DealSnapshot = {
  archived: boolean;
  /** Null when the source did not carry a readable status. */
  status: string | null;
  emails: string[];
};

/**
 * The deal as the trigger delivered it, or the reason the page must be read.
 * Free: no Notion call.
 *
 * - A native Notion trigger item (Updated Properties in Data Source Item on
 *   Deals, watching Status) is a page object with FLATTENED properties at the
 *   top level. It carries Status, so it is only trusted when that reads.
 * - The Deals database automation posts `{data: <page>}` with REST-shaped
 *   properties, limited to the ones the automation was set to send: Contact
 *   Email but not Status. The automation fires only on Closed Won, so its
 *   status is taken from that condition (status: null).
 *
 * The rollup in either is read at the moment the status changed. The status is
 * what fires this, not the Contact relation, so the snapshot is current.
 */
function snapshotFromTrigger(
  raw: unknown,
  pageId: string,
): { snap?: DealSnapshot; reason?: string } {
  const o = raw && typeof raw === "object" ? (raw as any) : undefined;
  if (!o) return { reason: "no-object" };
  const archivedOf = (p: any) => Boolean(p?.archived || p?.is_archived || p?.in_trash);

  // Native trigger item.
  if (o.object === "page" && o.properties && typeof o.properties === "object" && !o.data) {
    if (dashUuid(firstString(o.id)) !== pageId) return { reason: "page-id-mismatch" };
    const props = o.properties;
    const status = statusName(props[DEAL_STATUS_PROP]);
    if (status === null) return { reason: "trigger-item-status-unreadable" };
    // A non-won status needs no emails: decide before looking at them.
    if (status !== WON_STATUS) return { snap: { archived: archivedOf(o), status, emails: [] } };
    if (!(DEAL_CONTACT_EMAIL_PROP in props)) return { reason: "trigger-item-no-contact-email-prop" };
    const emails = flatEmails(props[DEAL_CONTACT_EMAIL_PROP]);
    if (emails === null) return { reason: "trigger-item-contact-email-unreadable" };
    return { snap: { archived: archivedOf(o), status, emails } };
  }

  // Database automation webhook.
  const page = o.data;
  if (page && typeof page === "object" && page.object === "page" && page.properties) {
    if (dashUuid(firstString(page.id)) !== pageId) return { reason: "page-id-mismatch" };
    if (!(DEAL_CONTACT_EMAIL_PROP in page.properties)) return { reason: "payload-no-contact-email-prop" };
    const emails = rollupEmails(page.properties[DEAL_CONTACT_EMAIL_PROP]);
    if (emails === null) return { reason: "payload-contact-email-unreadable" };
    const status = page.properties[DEAL_STATUS_PROP]
      ? statusName(page.properties[DEAL_STATUS_PROP])
      : null;
    return { snap: { archived: archivedOf(page), status, emails } };
  }

  return { reason: "no-page-object" };
}

// --- Workflow -----------------------------------------------------------------

export default defineDurable<Input>(
  "deal-won-to-newsletter-subscriber",
  async (ctx, rawInput) => {
    const payload = normalizeInput(rawInput);

    // Guard first, before any id extraction — see isEmptyPing above.
    if (isEmptyPing(payload)) {
      console.log("empty payload — treating as a ping of the catch URL, not an event");
      return { skipped: "empty-payload" } satisfies Outcome;
    }

    const dealPageId = extractPageId(payload);

    // Use the deal the trigger delivered (free). Read the page (1 task) only
    // for a bare id replayed by hand, or a payload whose shape we can't read.
    const fromTrigger = snapshotFromTrigger(payload, dealPageId);
    let deal: DealSnapshot;
    let source: string;
    if (fromTrigger.snap) {
      deal = fromTrigger.snap;
      source = "trigger";
    } else {
      console.log(`Reading deal ${dealPageId} from Notion: ${fromTrigger.reason}`);
      source = "notion";
      deal = await ctx.step("fetch-deal-page", async () => {
        const res = await sdk.fetch(`${NOTION_API}/pages/${dealPageId}`, {
          connection: NOTION_CONNECTION,
          headers: { "Notion-Version": NOTION_VERSION },
        });
        if (!res.ok) {
          throw new Error(
            `Notion get page ${dealPageId} failed (${res.status}): ${await res.text()}`,
          );
        }
        const page = (await res.json()) as any;
        // Reduce inside the step: a Notion deal page is large and checkpointing
        // the whole thing buys nothing downstream.
        const emails = rollupEmails(page?.properties?.[DEAL_CONTACT_EMAIL_PROP]);
        if (emails === null) {
          throw new Error(
            `Deal ${dealPageId} has no readable ${DEAL_CONTACT_EMAIL_PROP} rollup: ${JSON.stringify(page?.properties?.[DEAL_CONTACT_EMAIL_PROP] ?? null).slice(0, 300)}`,
          );
        }
        return {
          archived: Boolean(page?.archived || page?.in_trash),
          status: statusName(page?.properties?.[DEAL_STATUS_PROP]) ?? "",
          emails,
        } satisfies DealSnapshot;
      });
    }

    if (deal.archived) {
      return { skipped: "deal-page-archived", dealPageId, source } satisfies Outcome;
    }

    // Only a won deal subscribes anyone. The native trigger fires on every
    // Status change, and a page read checks the status as it is now, so a deal
    // moved out of Closed Won (a mistaken win, corrected) subscribes nobody.
    // `null` means the source carried no status: the automation payload, whose
    // own condition is Closed Won.
    if (deal.status !== null && deal.status !== WON_STATUS) {
      console.log(`Deal ${dealPageId} is "${deal.status}", not ${WON_STATUS} — skipping.`);
      return { skipped: "not-closed-won", dealPageId, status: deal.status, source } satisfies Outcome;
    }

    const emails = deal.emails;

    // The classic Zap's "Contact Email Populated" filter. A won deal whose
    // contact has no email on file is a real event with nothing to do — skip,
    // don't raise.
    if (emails.length === 0) {
      console.log(
        `Deal ${dealPageId} has no ${DEAL_CONTACT_EMAIL_PROP} — nothing to subscribe, skipping.`,
      );
      return { skipped: "no-contact-email", dealPageId, source } satisfies Outcome;
    }

    // Usually exactly one, but a deal can carry more than one contact and the
    // classic Zap would have flattened them into a single unusable string.
    //
    // Look before writing. Buttondown answers a re-subscribe with "This
    // subscriber was blocked by your firewall" — indistinguishable from a
    // genuine firewall refusal of a brand-new address, and retrying it five
    // times cannot change the verdict. Checking first removes the ambiguity: a
    // known address short-circuits, so any refusal further down is real and
    // deserves to fail loudly. A miss returns `{data: []}`, not an error.
    const results = await Promise.all(
      emails.map(async (email, index) => {
        const existing = await ctx.step(`check-existing-${index}`, async () => {
          const res = await sdk.runAction({
            appKey: BUTTONDOWN_APP_KEY,
            actionType: "search",
            actionKey: "subscriber",
            connection: BUTTONDOWN_CONNECTION,
            inputs: { email },
          });
          return { subscriberId: (res.data?.[0] as any)?.id ?? null };
        });

        if (existing.subscriberId) {
          console.log(`${email} is already a Buttondown subscriber — nothing to do.`);
          return {
            email,
            alreadySubscribed: true,
            subscriberId: existing.subscriberId,
          };
        }

        return ctx.step(`subscribe-${index}`, async () => {
          try {
            const res = await sdk.runAction({
              appKey: BUTTONDOWN_APP_KEY,
              actionType: "write",
              actionKey: "subscriber",
              connection: BUTTONDOWN_CONNECTION,
              inputs: { email, automatically_activate: true },
            });
            return {
              email,
              subscribed: true,
              subscriberId: (res.data?.[0] as any)?.id ?? null,
            };
          } catch (err) {
            // Narrow race window only: the button-side sibling Zap can subscribe
            // the same address between the check above and this write. Anything
            // else — including a real firewall refusal — throws.
            const msg = String((err as Error)?.message ?? err);
            if (!/already exists|already subscribed|duplicate/i.test(msg)) throw err;
            console.log(`${email} was subscribed by another run mid-flight — treating as done.`);
            return { email, subscribed: true, raced: true };
          }
        });
      }),
    );

    return { dealPageId, source, emails, results } satisfies Outcome;
  },
);
