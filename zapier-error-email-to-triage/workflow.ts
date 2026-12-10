// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/zapier-error-email-to-triage
import { defineDurable } from "@zapier/zapier-durable";
import { createZapierSdk } from "@zapier/zapier-sdk";
import {
  createZapierSdk as createExperimentalSdk,
  createZapierApi,
  ZAPIER_BASE_URL,
} from "@zapier/zapier-sdk/experimental";

const sdk = createZapierSdk();
// Code Workflows surface (getWorkflow, getDurableRun) and its raw API client,
// both on the durable's own ambient credentials. Verified 2026-10-03 with
// run-durable: inside the sandbox these read the work.flowers account's
// workflows and run history with no extra connection. `any` because the
// experimental method shapes shift release to release.
const workflows = createExperimentalSdk() as any;
const zapierApi = createZapierApi({ baseUrl: ZAPIER_BASE_URL } as any) as any;

// --- Bindings --------------------------------------------------------------
// The Gmail credential lives on the TRIGGER (zap.json trigger.authentication_id);
// the workflow code never calls Gmail.
const NOTION_CONNECTION = "notion_wf";
const NOTION_API = "https://api.notion.com/v1";
const NOTION_VERSION = "2026-12-01";

/** "Zapier Error Triage". Formerly the zapier-durables-docs worker's managed
 *  `errors` database; detached from the worker 2026-10-03, so every column is
 *  ordinary and writable. */
const TRIAGE_DS = "db78a092-515d-40e6-9416-aab114460f86";

/** "Zapier Zaps", still synced daily by the worker's `zapsSync`. One row per
 *  durable in the work.flowers Zapier account, keyed on `Workflow ID`. Used
 *  only to link the ticket — a Zap deployed since the last sync has no row yet,
 *  and still gets its ticket. */
const ZAPS_DS = "261b21a7-7d9a-4d0e-bf8a-4aebcbbdee44";

/** "Zapier Error Triage index" Zapier Table (created 2026-12-10). Table reads
 *  and writes cost no Zapier tasks, while every Notion call through `sdk.fetch`
 *  costs one, so this Table answers the two lookups that used to be Notion
 *  queries on every alert:
 *
 *  - `zap:<workflow id>` → the Zap's row in Zapier Zaps. Filled on the first
 *    Notion hit and read from here afterwards; a miss falls back to Notion, so
 *    a deleted row only costs one query.
 *  - `ticket:<signature hash>` → the ticket for that signature. Written when a
 *    ticket is created and backfilled for every ticket that existed on
 *    2026-12-10, so a MISS here means a new signature and the ticket is created
 *    without asking Notion first. A hit still reads the ticket by signature
 *    from Notion, since `Status` and `Occurrences` are edited there by hand.
 *
 *  The Signature column holds the full signature, checked on read so a hash
 *  collision can't land an alert on another fault's ticket. */
const INDEX_TABLE = "01M9FP810XKYVW4V3AXZ932T2C";
const IX_KEY = "f1";
const IX_PAGE_ID = "f2";
const IX_SIGNATURE = "f3";

/** The Zap Runs relation is no longer written. The failed run is minutes old
 *  when its alert arrives and the Runs DB is synced daily, so the lookup paid a
 *  Notion query per alert and linked nothing: 0 of the 36 tickets this Zap
 *  created from 2026-10-04 to 2026-12-10 had a run linked. The ticket's
 *  signature carries the workflow id, and `First Seen`/`Last Seen` the run's
 *  start, which is enough to find the run in Zapier. */

/** Which failed run an alert email is about. Observed 2026-09: the email lands
 *  ~2s after the run's `updated_at`. The window is generous on the early side
 *  (a run that retried for minutes) and allows a little clock skew late. */
const RUN_MATCH_BEFORE_MS = 30 * 60 * 1000;
const RUN_MATCH_AFTER_MS = 2 * 60 * 1000;
/** Run history pages are newest-first, 100 a page. A busy Zap does ~100 runs a
 *  day, so this reaches a few days back — far past any alert we act on. */
const MAX_RUN_PAGES = 10;

const ALERT_SENDER = "notifications@mail.zapier.com";

/** This Zap's own name and workflow id. Its own alerts are skipped: on
 *  2026-10-26 Zapier's daily compute-spend limit stopped runs from starting,
 *  each unstarted run sent a "couldn't run" email, and each email triggered
 *  another unstarted run — ~16 runs a minute until the Zap was disabled. An
 *  unstarted run never reaches this code, so the trigger's Gmail query
 *  excludes the name too (zap.json); this guard covers a run that does start
 *  and fails the same way every time (e.g. Notion down). Zapier's email to the
 *  owner is still the alert for this Zap's own failures. */
const SELF_ZAP_NAME = "zapier-error-email-to-triage";
const SELF_WORKFLOW_ID = "01a101d0-37d9-7174-add7-b0528051e06e";

/** Status options on the triage data source. A repeat of a `Resolved` ticket
 *  reopens it; `Won't fix` is a deliberate verdict and stays closed. */
const STATUS_NEW = "Untriaged";
const STATUS_REOPENABLE = new Set(["Resolved"]);

/** Title message length, as the worker had it. */
const TITLE_MESSAGE_MAX = 70;

/** How much of the normalised message the signature keeps. Same as the
 *  worker's errorsDelta used, so the key length stays familiar. */
const SIGNATURE_MESSAGE_MAX = 120;

/** Notion rich text caps at 2000 characters per value. */
const TEXT_MAX_CHARS = 1900;

// --- Pure helpers ----------------------------------------------------------
function normalizeInput(rawInput: unknown): unknown {
  // The trigger pipeline can deliver input double-encoded (a JSON string of a
  // JSON string), while run-durable delivers it single-encoded.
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

/** Empty = no keys, or only wrapper keys with nothing in them. See the shared
 *  rules: a polling Gmail trigger should never deliver this, but a manual
 *  `trigger-workflow` or a test run can. */
function isEmptyPing(raw: unknown): boolean {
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

function firstString(...vals: unknown[]): string | null {
  for (const v of vals) {
    if (typeof v === "string" && v.trim() !== "") return v.trim();
    if (typeof v === "number") return String(v);
  }
  return null;
}

function clip(text: string, max = TEXT_MAX_CHARS): string {
  return text.length > max ? `${text.slice(0, max)}… (truncated)` : text;
}

/** cyrb53: a 53-bit string hash, as 14 hex characters. Pure integer maths (no
 *  crypto import, nothing the durable guard patches). Keys the ticket rows in
 *  the index Table, because a signature runs to ~300 characters. */
function hash53(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const n = 4294967296 * (2097151 & h2) + (h1 >>> 0);
  return n.toString(16).padStart(14, "0");
}

function zapIndexKey(workflowId: string): string {
  return `zap:${workflowId}`;
}

function ticketIndexKey(signature: string): string {
  return `ticket:${hash53(signature)}`;
}

interface IndexRow {
  recordId: string;
  pageId: string;
  signature: string;
}

/** A `find_record` result → the first row, or null. */
function indexRowOf(result: unknown): IndexRow | null {
  const rows = Array.isArray(result) ? result : [];
  const hit = rows[0] as { record_id?: unknown; old?: { data?: Record<string, unknown> } } | undefined;
  const recordId = firstString(hit?.record_id);
  const data = hit?.old?.data ?? {};
  const pageId = firstString(data[IX_PAGE_ID]);
  if (!recordId || !pageId) return null;
  return { recordId, pageId, signature: firstString(data[IX_SIGNATURE]) ?? "" };
}

/**
 * Strip the parts of an error message that vary between otherwise identical
 * failures. Ported from the worker's errorsDelta, where every rule was driven
 * by a message actually observed (appended JSON payload dumps, ids, ISO and
 * US-format timestamps, semver). Quoted substrings are kept on purpose — they
 * are usually the discriminating part (`Step "update-contact-record"`).
 */
function normaliseMessage(message: string): string {
  let text = message.replace(/\s+/g, " ").trim();
  text = text.replace(/:\s*[[{].*$/, "");
  text = text.replace(
    /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
    "<id>",
  );
  text = text.replace(/\b\d{4}-\d{2}-\d{2}T[\d:.]+Z?\b/g, "<ts>");
  text = text.replace(/\b\d{1,2}\/\d{1,2}\/\d{4},? \d{1,2}:\d{2}(:\d{2})? ?[AP]M\b/g, "<ts>");
  text = text.replace(/\b\d+\.\d+\.\d+\b/g, "<version>");
  return text.trim();
}

type AlertKind = "error" | "couldnt_run" | "needs_review";

/** Subject → kind. Zapier sends these subjects for Code Zaps:
 *  "had an error" for a failure in our code, "couldn't run" for a Zapier-side
 *  one (the 2026-09-15 platform outage, `upstream_rejected`), and, first seen
 *  2026-11-19, "Needs review: <zap>" when Zapier's automatic diagnosis has
 *  looked at a failed run and wants a fix approved. That email REPLACED the
 *  "had an error" one for its run (drive-invoice-to-xero, 2026-11-19), so it is
 *  the only alert some failures get.
 *
 *  By 2026-12-08 Zapier had renamed the diagnosis emails: "Fix ready for
 *  review: <zap>" (a fix awaits approval, `agma_approval_request`) and "Needs
 *  your attention: <zap>[ · <deployment>]" (Zapier could not fix it,
 *  `agma_escalation`). The latter was the ONLY alert for a
 *  zapier-partner-lead-status-to-notion failure on 2026-12-09, so it went
 *  unticketed until it was added here. A multi-deployment Zap's subject carries
 *  the deployment after " · ", which is not part of the Zap name.
 *  "Fix applied: <zap>" (`agma_fix_applied`) is not a failure alert: the run it
 *  fixed already had its own alert. */
const SUBJECT_PATTERNS: Array<[RegExp, AlertKind]> = [
  [/^Your Zap "(.+)" had an error$/, "error"],
  [/^Your Zap "(.+)" couldn['’]t run$/, "couldnt_run"],
  [/^Needs review: (.+?)(?: · .+)?$/, "needs_review"],
  [/^Fix ready for review: (.+?)(?: · .+)?$/, "needs_review"],
  [/^Needs your attention: (.+?)(?: · .+)?$/, "needs_review"],
];

const ERROR_TYPE_LABEL: Record<AlertKind, string> = {
  error: "Zap error",
  couldnt_run: "Couldn't run",
  needs_review: "Needs review",
};

/** A "Needs review" email names no error, only that one was diagnosed. When its
 *  run can't be found, the ticket gets this fixed message, so every such alert
 *  for a Zap lands on one ticket rather than scattering. */
const NEEDS_REVIEW_MESSAGE = "Zapier diagnosed a failed run and wants a fix approved in the editor";

/** Two alerts for one run (Zapier may send both "had an error" and "Needs
 *  review") must count once. Notion stores `Last Seen` to the minute
 *  (`…T00:42:00.000Z`, checked 2026-11-19), so a ticket whose Last Seen falls
 *  in the same minute as the matched run's start already counted it. Two
 *  distinct runs of one fault starting in the same minute also count once,
 *  which is an acceptable undercount. */
const LAST_SEEN_RESOLUTION_MS = 60 * 1000;

interface Alert {
  kind: AlertKind;
  zapName: string;
  workflowId: string;
  message: string;
  receivedAt: string; // raw, parsed to ISO inside a step
  messageId: string | null;
}

/**
 * The alert email's plain-text body, as observed 2026-09-30:
 *
 *   Workflow: slack-thread-to-notion-discussion
 *
 *   Error
 *   SyntaxError: Expected ',', got '}'
 *
 *   Open in workflow manager
 *   (https://zapier.com/workflow/01a05bff-37b5-7b12-b5aa-3bbafe623e84?utm_…)
 *
 * The message is hard-wrapped at ~60 columns, so the lines between `Error` and
 * `Open in workflow manager` are re-joined into one. The workflow id is read
 * off the editor link — it is the only id the email carries.
 *
 * A "Needs review" email (2026-11-19) has no `Workflow:` line and no `Error`
 * block. Its id is in the "Review workflow" link,
 * `zapier.com/workflow/<id>/v/<version>?…&source=agma_approval_request…`,
 * which the same pattern reads.
 */
function parseAlertBody(body: string): { zapName: string | null; workflowId: string | null; message: string | null } {
  const text = body.replace(/\r\n?/g, "\n");
  const zapName = text.match(/^Workflow:\s*(.+)$/m)?.[1]?.trim() ?? null;
  const workflowId =
    text.match(/zapier\.com\/workflow\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i)?.[1]?.toLowerCase() ?? null;
  const block = text.match(/^Error\s*\n([\s\S]*?)\n\s*Open in workflow manager/m)?.[1] ?? "";
  const message = block.replace(/\s+/g, " ").trim() || null;
  return { zapName, workflowId, message };
}

/**
 * The Gmail payload → an Alert, or a reason it is not one.
 *
 * `not-an-alert` (another sender or subject that slipped through the trigger's
 * fuzzy Gmail search) is a skip. An email that IS a Zapier alert but whose body
 * we cannot parse throws instead: that is a template change on Zapier's side,
 * and silently skipping it is how failures go unticketed.
 */
function extractAlert(raw: unknown): { alert: Alert } | { skip: string } {
  const o = (raw ?? {}) as Record<string, any>;
  const m = (o.message ?? o.data ?? o) as Record<string, any>;
  const subject = firstString(m.subject) ?? "";
  const from = (firstString(m.from?.email, m.from) ?? "").toLowerCase();

  let kind: AlertKind | null = null;
  let subjectZap: string | null = null;
  for (const [re, k] of SUBJECT_PATTERNS) {
    const hit = subject.match(re);
    if (hit) {
      kind = k;
      subjectZap = hit[1];
      break;
    }
  }
  if (!kind || !from.includes(ALERT_SENDER)) {
    if (!subject && !from) {
      throw new Error(
        `Unrecognised payload: no subject or sender. Keys: ${Object.keys(m).slice(0, 20).join(", ")}`,
      );
    }
    return { skip: `not-an-alert: from "${from}", subject "${subject}"` };
  }
  if (subjectZap === SELF_ZAP_NAME) return { skip: "self-alert" };

  const body = firstString(m.body_plain, m.text_body, m.body) ?? "";
  const parsed = parseAlertBody(body);
  if (kind === "needs_review") {
    // No error text to read, so check the template another way: the review
    // link is what makes this the diagnosis email. Its `source` is
    // `agma_approval_request` when a fix awaits approval, and
    // `agma_escalation` when Zapier could not fix the run itself (first seen
    // 2026-11-20, supercut-to-youtube).
    if (!/agma_(approval_request|escalation)/.test(body)) parsed.workflowId = null;
    parsed.message = NEEDS_REVIEW_MESSAGE;
  }
  if (!parsed.workflowId || !parsed.message) {
    throw new Error(
      `Zapier alert email "${subject}" did not parse (workflowId=${parsed.workflowId ?? "missing"}, ` +
        `message=${parsed.message ? "ok" : "missing"}) — has the email template changed? ` +
        `Body starts: ${body.replace(/\s+/g, " ").slice(0, 400)}`,
    );
  }
  if (parsed.workflowId === SELF_WORKFLOW_ID) return { skip: "self-alert" };
  return {
    alert: {
      kind,
      zapName: parsed.zapName ?? subjectZap ?? parsed.workflowId,
      workflowId: parsed.workflowId,
      message: parsed.message,
      receivedAt: firstString(m.date, m.internal_date, m.received_at) ?? "",
      messageId: firstString(m.message_id, m.id),
    },
  };
}

/**
 * What a ticket is keyed and titled on. Built from the failed RUN when it can be
 * found — then it matches the worker's errorsDelta tickets exactly, so a fault
 * ticketed before 2026-10-03 recurs onto its existing ticket — and from the
 * email alone when it cannot.
 */
interface Failure {
  errorType: string;
  message: string;
  failingStep: string | null;
  runId: string | null;
  durableRunId: string | null;
  at: string | null; // run created_at, when known
}

function failureFromAlert(alert: Alert): Failure {
  return {
    errorType: ERROR_TYPE_LABEL[alert.kind],
    message: alert.message,
    failingStep: null,
    runId: null,
    durableRunId: null,
    at: null,
  };
}

/** The worker's `errorType` / `errorMessage`: `details.name` is the useful one
 *  (`StepExhaustedError`, `DeterminismViolation`); the outer code
 *  (`execution_failed`, `upstream_rejected`) is the fallback.
 *
 *  A `StepExhaustedError` names only the step ("Step "x" exhausted all retry
 *  attempts."), so every cause on that step used to share one ticket. On
 *  2026-12-09 a Zapier-side `action_not_found` on xero-invoice-alerts'
 *  fetch-invoices landed as the 9th occurrence of an unrelated ticket marked
 *  Won't fix, where nobody would look. The run row carries the step's last
 *  error under `details.cause`, so its code and message are appended: a new
 *  cause gets a new ticket, and a Won't-fix verdict keeps covering only the
 *  cause it was made for. */
function failureFromRun(run: any): Failure {
  const e = run?.error ?? {};
  const base = firstString(e?.details?.message, e?.message) ?? "";
  const cause = causeOf(e?.details?.cause);
  return {
    errorType: firstString(e?.details?.name, e?.code) ?? "unknown",
    message: cause ? `${base}${CAUSE_SEPARATOR}${cause}` : base,
    failingStep: null,
    runId: firstString(run?.id),
    durableRunId: firstString(run?.durable_run_id),
    at: firstString(run?.created_at),
  };
}

/** `<code>: <message>` for a step's final error, e.g. `action_not_found: The
 *  action you are trying to use cannot be found.` The most specific code wins:
 *  the API's own `errors[0].code`, then the error's `code`, then its `name`. */
function causeOf(cause: any): string | null {
  if (!cause || typeof cause !== "object") return null;
  const code = firstString(
    Array.isArray(cause.errors) ? cause.errors[0]?.code : null,
    cause.code,
    cause.name,
  );
  const message = firstString(cause.message);
  if (!code && !message) return null;
  return [code, message].filter(Boolean).join(": ");
}

/** The cause half of a run's message gets its own budget, so a long step name
 *  can't push the cause out of the signature. */
const CAUSE_SEPARATOR = " Cause: ";

function signatureOf(workflowId: string, f: Failure): string {
  const at = f.message.indexOf(CAUSE_SEPARATOR);
  const head = at >= 0 ? f.message.slice(0, at) : f.message;
  const cause = at >= 0 ? f.message.slice(at + CAUSE_SEPARATOR.length) : "";
  let normalised = normaliseMessage(head).slice(0, SIGNATURE_MESSAGE_MAX) || "-";
  if (cause) normalised += ` ← ${normaliseMessage(cause).slice(0, SIGNATURE_MESSAGE_MAX)}`;
  return [workflowId, f.errorType, normalised].join(" · ");
}

/** The worker's title: the failing step when the journal named one, else the
 *  message — `<zap> · Error` alone was unusable in a list. */
function titleOf(zapName: string, f: Failure): string {
  if (f.failingStep) return `${zapName} · ${f.errorType} in ${f.failingStep}`;
  const normalised = normaliseMessage(f.message);
  if (!normalised) return `${zapName} · ${f.errorType}`;
  const summary =
    normalised.length > TITLE_MESSAGE_MAX ? `${normalised.slice(0, TITLE_MESSAGE_MAX).trimEnd()}…` : normalised;
  return `${zapName} · ${f.errorType}: ${summary}`;
}

/**
 * The failed run this alert is about: status `failed`, not an editor draft
 * run, finished within the match window around the email, closest wins.
 * `runs` are raw API rows; `seenAtMs` is the email's timestamp.
 */
function pickRun(runs: any[], seenAtMs: number): any | null {
  let best: any = null;
  let bestGap = Infinity;
  for (const run of runs) {
    if (run?.status !== "failed" || run?.kind === "draft") continue;
    const t = Date.parse(run.updated_at ?? run.created_at ?? "");
    if (Number.isNaN(t)) continue;
    if (t < seenAtMs - RUN_MATCH_BEFORE_MS || t > seenAtMs + RUN_MATCH_AFTER_MS) continue;
    const gap = Math.abs(seenAtMs - t);
    if (gap < bestGap) {
      best = run;
      bestGap = gap;
    }
  }
  return best;
}

/** The last operation that did not complete — the worker's `failureDetail`.
 *  Earlier non-completed ones can retry and recover. */
function failingOperation(ops: any[]): { step: string | null; cause: string | null } {
  const failed = ops.filter((op) => op?.status && op.status !== "completed");
  const last = failed[failed.length - 1];
  if (!last) return { step: null, cause: null };
  const parts = [last.error?.name, last.error?.message].filter(Boolean);
  return { step: firstString(last.name), cause: parts.length ? parts.join(": ") : null };
}

/** True when a ticket already counted this run: only decidable when the run was
 *  found, since then `occurredAt` is the run's own start, not the email's time. */
function alreadyCounted(lastSeen: string | null, occurredAt: string, runFound: boolean): boolean {
  if (!runFound || !lastSeen) return false;
  const a = Date.parse(lastSeen);
  const b = Date.parse(occurredAt);
  if (Number.isNaN(a) || Number.isNaN(b)) return false;
  return Math.floor(a / LAST_SEEN_RESOLUTION_MS) === Math.floor(b / LAST_SEEN_RESOLUTION_MS);
}

function richText(text: string): Array<Record<string, unknown>> {
  return [{ type: "text", text: { content: clip(text) } }];
}

// --- Notion I/O (each must be called inside a ctx.step) ----------------------
async function notion(path: string, method: string, body?: unknown): Promise<any> {
  const res = await sdk.fetch(`${NOTION_API}${path}`, {
    connection: NOTION_CONNECTION,
    method,
    headers: { "Notion-Version": NOTION_VERSION, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`Notion ${method} ${path} failed (${res.status}): ${text.slice(0, 500)}`);
    (err as any).status = res.status;
    (err as any).body = text;
    throw err;
  }
  return text ? JSON.parse(text) : null;
}

/** `properties` lists every property read from the row: from Notion-Version
 *  2026-12-01 a query returns only the title unless properties are listed, and
 *  an unlisted one reads back as absent, not as an error. */
async function queryOne(dataSource: string, filter: unknown, properties: readonly string[]): Promise<any | null> {
  const fp = properties.map((p) => `filter_properties=${encodeURIComponent(p)}`).join("&");
  const json = await notion(`/data_sources/${dataSource}/query?${fp}`, "POST", { filter, page_size: 2 });
  const results: any[] = Array.isArray(json?.results) ? json.results : [];
  if (results.length > 1) {
    console.log(`warning: ${results.length}+ rows in ${dataSource} matched ${JSON.stringify(filter)}; using the first`);
  }
  return results[0] ?? null;
}

/** Repo rule 5, raw-API form: ask for the data source's default template, and
 *  retry without it when the data source has none. */
async function createPageWithTemplate(properties: Record<string, unknown>): Promise<any> {
  const parent = { type: "data_source_id", data_source_id: TRIAGE_DS };
  try {
    return await notion("/pages", "POST", { parent, properties, template: { type: "default" } });
  } catch (err) {
    const status = (err as any)?.status;
    const body = String((err as any)?.body ?? "");
    if (status !== 400 || !/template/i.test(body)) throw err;
    return await notion("/pages", "POST", { parent, properties });
  }
}

// --- Zapier Table I/O (each must be called inside a ctx.step; free) ---------
async function findIndexRow(key: string): Promise<IndexRow | null> {
  const res = await sdk.runAction({
    appKey: "TableCLIAPI",
    actionType: "search",
    actionKey: "find_record",
    inputs: {
      table_id: INDEX_TABLE,
      filter_count: "1",
      use_stored_order: false,
      field_data_key: IX_KEY,
      operator: "exact",
      lookup_value: key,
      _zap_search_multiple_results: "first",
      _zap_search_success_on_miss: true,
    },
  });
  return indexRowOf((res as { data?: unknown }).data);
}

/** Point `key` at `pageId`: update the row when one exists, else add one. */
async function writeIndexRow(key: string, pageId: string, signature: string, recordId: string | null): Promise<void> {
  const fields = {
    [`new__data__${IX_KEY}`]: key,
    [`new__data__${IX_PAGE_ID}`]: pageId,
    [`new__data__${IX_SIGNATURE}`]: signature,
  };
  await sdk.runAction({
    appKey: "TableCLIAPI",
    actionType: "write",
    actionKey: recordId ? "update_record" : "create_record",
    inputs: recordId ? { table_id: INDEX_TABLE, record_id: recordId, ...fields } : { table_id: INDEX_TABLE, ...fields },
  });
}

function numberProp(page: any, name: string): number {
  const v = page?.properties?.[name]?.number;
  return typeof v === "number" ? v : 0;
}

function statusProp(page: any, name: string): string | null {
  return page?.properties?.[name]?.status?.name ?? null;
}

function relationIds(page: any, name: string): string[] {
  const rel = page?.properties?.[name]?.relation;
  return Array.isArray(rel) ? rel.map((r: any) => String(r.id)) : [];
}

// --- Zapier I/O (each must be called inside a ctx.step) ---------------------

/** True for a workflow in this account, false for one Zapier cannot find —
 *  which is what a Knoxx-account Zap's id gets (verified 2026-10-03). Anything
 *  else throws, so a transient failure retries instead of skipping a real Zap. */
async function workflowInAccount(workflowId: string): Promise<boolean> {
  try {
    await workflows.getWorkflow({ workflow: workflowId });
    return true;
  } catch (err) {
    if (/not found/i.test(String((err as Error)?.message ?? err))) return false;
    throw err;
  }
}

/**
 * Walk the workflow's run history newest-first until it is older than the
 * match window, then pick the run. Through the raw API client rather than
 * `listWorkflowRuns`: the SDK's response schema rejects a whole page that
 * contains an editor draft run (no `trigger_id`), the same reason the worker
 * switched (notion-workers zapier-durables-docs CLAUDE.md).
 */
async function findFailedRun(workflowId: string, seenAtMs: number): Promise<any | null> {
  const floor = seenAtMs - RUN_MATCH_BEFORE_MS;
  let cursor: string | undefined;
  for (let page = 0; page < MAX_RUN_PAGES; page++) {
    const searchParams: Record<string, string> = { limit: "100" };
    if (cursor) searchParams.cursor = cursor;
    const res = await zapierApi.get(
      `/code-substrate-workflows/api/v0/workflows/${encodeURIComponent(workflowId)}/runs`,
      { searchParams, authRequired: true },
    );
    const runs: any[] = Array.isArray(res?.results) ? res.results : [];
    const hit = pickRun(runs, seenAtMs);
    if (hit) return hit;
    const oldest = runs.length ? Date.parse(runs[runs.length - 1]?.created_at ?? "") : NaN;
    cursor = res?.meta?.next_cursor ?? undefined;
    if (!cursor || Number.isNaN(oldest) || oldest < floor) return null;
  }
  return null;
}

// --- Workflow --------------------------------------------------------------
const workflow = defineDurable("zapier-error-email-to-triage", async (ctx, rawInput) => {
  const payload = normalizeInput(rawInput);
  if (isEmptyPing(payload)) {
    console.log("empty payload, skipping");
    return { skipped: "empty-payload" };
  }

  const extracted = extractAlert(payload);
  if ("skip" in extracted) {
    console.log(`skipping: ${extracted.skip}`);
    return { skipped: extracted.skip };
  }
  const alert = extracted.alert;

  // Knoxx-account Zaps alert the same inbox. Asking Zapier directly, rather
  // than the daily-synced Zaps table, means a brand-new work.flowers Zap is
  // never mistaken for a foreign one.
  const inAccount = await ctx.step("check-account", async () => workflowInAccount(alert.workflowId));
  if (!inAccount) {
    console.log(`skipping: workflow ${alert.workflowId} (${alert.zapName}) is not in the work.flowers account`);
    return { skipped: "not-a-work.flowers-zap", workflowId: alert.workflowId, zapName: alert.zapName };
  }

  // The email's own timestamp, not the run's clock — Date lives in a step.
  const seenAt = await ctx.step("seen-at", async () => {
    const parsed = alert.receivedAt ? Date.parse(alert.receivedAt) : NaN;
    const ms = Number.isNaN(parsed)
      ? Number.isNaN(Number(alert.receivedAt)) || !alert.receivedAt
        ? Date.now()
        : Number(alert.receivedAt)
      : parsed;
    return new Date(ms).toISOString();
  });

  // Run detail is enrichment: if it cannot be found the ticket is still made,
  // from the email alone.
  const run = await ctx.step("find-run", async () => {
    try {
      return await findFailedRun(alert.workflowId, Date.parse(seenAt));
    } catch (err) {
      console.log(`run lookup failed, falling back to the email: ${String((err as Error)?.message ?? err).slice(0, 300)}`);
      return null;
    }
  });

  const failure: Failure = run ? failureFromRun(run) : failureFromAlert(alert);
  if (!run) console.log(`no matching failed run found for ${alert.workflowId} near ${seenAt}; using the email`);

  if (failure.durableRunId) {
    const durableRunId = failure.durableRunId;
    const detail = await ctx.step("run-journal", async () => {
      try {
        const res = await workflows.getDurableRun({ run: durableRunId });
        const ops: any[] = res?.data?.execution?.operations ?? [];
        return failingOperation(ops);
      } catch (err) {
        console.log(`getDurableRun failed for ${durableRunId}: ${String((err as Error)?.message ?? err).slice(0, 300)}`);
        return { step: null, cause: null };
      }
    });
    failure.failingStep = detail.step;
    // The root cause is what someone acts on, and the run's own error often
    // names none ("Step … exhausted all retry attempts"). Logged for run
    // history; the ticket body belongs to whoever triages (see README).
    if (detail.cause) console.log(`root cause: ${detail.cause.slice(0, 500)}`);
  }

  const signature = signatureOf(alert.workflowId, failure);
  const occurredAt = failure.at ?? seenAt;

  // The Zap's row, for the `Zap` relation: free from the index Table once
  // cached. A miss asks Notion (1 task) and caches a hit. A Zap with no row yet
  // (deployed since the last daily zapsSync) misses every time until it has one.
  const zapId = await ctx.step("find-zap-row", async () => {
    const key = zapIndexKey(alert.workflowId);
    const cached = await findIndexRow(key);
    if (cached) return cached.pageId;
    const zapPage = await queryOne(ZAPS_DS, { property: "Workflow ID", rich_text: { equals: alert.workflowId } }, ["title"]);
    if (!zapPage) return null;
    await writeIndexRow(key, String(zapPage.id), "", null);
    return String(zapPage.id);
  });

  // The ticket. The index Table says whether this signature has one, for free;
  // only then is Notion asked for its current state (1 task). A signature the
  // Table doesn't know is new, so it costs nothing to rule out.
  const indexRow = await ctx.step("find-ticket-index", async () => findIndexRow(ticketIndexKey(signature)));
  const indexed = indexRow && indexRow.signature === signature ? indexRow : null;
  if (indexRow && !indexed) {
    console.log(`index row ${indexRow.recordId} has another signature under the same hash; treating as new`);
  }

  const existing = indexed
    ? await ctx.step("find-ticket", async () => {
        const page = await queryOne(TRIAGE_DS, {
          property: "Signature",
          rich_text: { equals: signature },
        }, ["Occurrences", "Status", "Zap", "Last Seen"]);
        if (!page) return null;
        return {
          id: String(page.id),
          occurrences: numberProp(page, "Occurrences"),
          status: statusProp(page, "Status"),
          zapLinked: relationIds(page, "Zap").length > 0,
          lastSeen: (page?.properties?.["Last Seen"]?.date?.start as string | undefined) ?? null,
        };
      })
    : null;
  // An index row whose ticket is gone (trashed, or its Signature edited) gets
  // a new ticket, and the row is repointed below.
  if (indexed && !existing) console.log(`index row ${indexed.recordId} points at a ticket that no longer matches; creating a new one`);

  if (existing && alreadyCounted(existing.lastSeen, occurredAt, Boolean(run))) {
    console.log(`ticket ${existing.id} already counted run ${failure.runId}; second alert for the same run, no change`);
    return { action: "duplicate-alert", ticketId: existing.id, signature, runFound: true };
  }

  if (existing) {
    const reopen = existing.status !== null && STATUS_REOPENABLE.has(existing.status);
    await ctx.step("update-ticket", async () => {
      const properties: Record<string, unknown> = {
        Occurrences: { number: existing.occurrences + 1 },
        "Last Seen": { date: { start: occurredAt } },
        "Error Message": { rich_text: richText(failure.message) },
      };
      if (failure.failingStep) properties["Failing Step"] = { rich_text: richText(failure.failingStep) };
      if (reopen) properties.Status = { status: { name: STATUS_NEW } };
      if (!existing.zapLinked && zapId) properties.Zap = { relation: [{ id: zapId }] };
      await notion(`/pages/${existing.id}`, "PATCH", { properties });
      return null;
    });
    if (existing.id !== indexed?.pageId) {
      await ctx.step("repoint-ticket-index", async () =>
        writeIndexRow(ticketIndexKey(signature), existing.id, signature, indexed?.recordId ?? null),
      );
    }
    return {
      action: "updated",
      ticketId: existing.id,
      signature,
      occurrences: existing.occurrences + 1,
      reopened: reopen,
      runFound: Boolean(run),
    };
  }

  const created = await ctx.step("create-ticket", async () => {
    const properties: Record<string, unknown> = {
      Ticket: { title: richText(titleOf(alert.zapName, failure)) },
      Signature: { rich_text: richText(signature) },
      "Error Type": { rich_text: richText(failure.errorType) },
      "Error Message": { rich_text: richText(failure.message) },
      Occurrences: { number: 1 },
      "First Seen": { date: { start: occurredAt } },
      "Last Seen": { date: { start: occurredAt } },
      Status: { status: { name: STATUS_NEW } },
    };
    if (failure.failingStep) properties["Failing Step"] = { rich_text: richText(failure.failingStep) };
    if (zapId) properties.Zap = { relation: [{ id: zapId }] };
    const page = await createPageWithTemplate(properties);
    return { id: String(page?.id ?? ""), url: firstString(page?.url) };
  });

  // Written after the ticket, so a failure here leaves a ticket the Table
  // doesn't know; the next alert for it then opens a duplicate, which is the
  // repo's accepted posture (README, "Concurrency"). Updating a row whose
  // signature merely collided would hide the other ticket, so that case adds
  // a row instead.
  await ctx.step("write-ticket-index", async () =>
    writeIndexRow(ticketIndexKey(signature), created.id, signature, indexed?.recordId ?? null),
  );

  return { action: "created", ticketId: created.id, url: created.url, signature, runFound: Boolean(run) };
});

export default workflow;
