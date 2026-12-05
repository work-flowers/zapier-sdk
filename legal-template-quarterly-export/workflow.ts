// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/legal-template-quarterly-export
//
// Quarterly snapshot of workFlowers' legal templates. Notion keeps page history
// for 90 days on our plan, so this is the long-term record of each template's
// wording (TKT-1087). Every page template in Agreement Pipeline, plus the
// website MSA and DPA and the Legal Template Changelog, is read through the
// Notion API and written to a dated folder in Drive, twice: the raw block tree
// as JSON (the exact record) and Notion's own markdown export (for reading, and
// the same text agreement-send-for-signing sends to eSignatures). No AI step:
// the text in Drive is exactly what the Notion API returned.
//
// Runs on the 1st of every month and exports only in January, April, July and
// October; the other months skip before any paid call. Manual runs:
//   {"force": true}                 export now, whatever the month
//   {"force": true, "dryRun": true} read and render everything, upload nothing

import { defineDurable, type DurableContext } from "@zapier/zapier-durable";
import { createZapierSdk } from "@zapier/zapier-sdk";

const sdk = createZapierSdk();

const NOTION_CONNECTION = "notion_wf";
const NOTION_API = "https://api.notion.com/v1";
const NOTION_VERSION = "2026-12-01";
const DRIVE_APP_KEY = "GoogleDriveCLIAPI";
const DRIVE_CONNECTION = "gdrive";

/** Agreement Pipeline data source: its page templates are listed at run time,
 *  so a template added later is exported with no code change. */
const AGREEMENT_PIPELINE_DATA_SOURCE = "42491b07-11ac-8198-b685-000bf23f6e17";

/** Pages exported alongside the templates. The MSA and DPA are not templates,
 *  but every SOW incorporates them "as in effect on the date of this SOW", so
 *  their old wording matters as much as a template's. */
const FIXED_PAGES: ReadonlyArray<{ name: string; id: string }> = [
  { name: "Master Services Agreement (website)", id: "30d91b07-11ac-809f-aa8a-d2045e2a6d89" },
  { name: "Data Processing Addendum (website)", id: "30d91b07-11ac-80dd-a814-ceae2ad65f95" },
  { name: "Legal Template Changelog", id: "42891b07-11ac-81aa-8ab3-d56470df0c43" },
];

/** Finance and Legal / Legal Template Archive (shared drive). Never the
 *  Signed Agreements folder: drive-signed-agreement-to-notion watches it. */
const ARCHIVE_FOLDER_ID = "1SeQPBW03KM9DTqTHR072p9bZPSUH31k3";

const EXPORT_MONTHS = [1, 4, 7, 10];
/** Account time zone (Asia/Singapore, UTC+8, no DST): the schedule fires at
 *  9:00 local on the 1st, which is still the 1st in UTC, but name the folder in
 *  local time regardless. */
const LOCAL_OFFSET_MS = 8 * 3600 * 1000;
/** Notion block types whose children are separate pages, not page content. */
const NO_RECURSE = new Set(["child_page", "child_database"]);

type Json = Record<string, unknown>;
type BlockNode = { block: Json; children: BlockNode[] };
type PageRead =
  | { ok: true; blocks: BlockNode[]; apiCalls: number }
  | { ok: false; error: string; apiCalls: number };
type ExportPage = { name: string; id: string; kind: "template" | "page" };

// ---------------------------------------------------------------- dates

function isoDateFromEpochMs(ms: number): string {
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

// ---------------------------------------------------------------- input

/** Manual-run flags. A schedule tick carries neither, so it takes the default
 *  path: export only in an export month. */
function readFlags(raw: unknown): { force: boolean; dryRun: boolean } {
  let v: unknown = raw;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      v = {};
    }
  }
  const o = v && typeof v === "object" ? (v as Json) : {};
  return { force: o.force === true, dryRun: o.dryRun === true };
}

// ---------------------------------------------------------------- Notion

async function notionGet(path: string): Promise<{ status: number; body: Json }> {
  const res = await sdk.fetch(`${NOTION_API}${path}`, {
    connection: NOTION_CONNECTION,
    headers: { "Notion-Version": NOTION_VERSION },
  });
  if (res.status === 429 || res.status >= 500) {
    throw new Error(`Notion ${res.status} on GET ${path}, retrying`);
  }
  const text = await res.text();
  let body: Json = {};
  try {
    body = JSON.parse(text) as Json;
  } catch {
    body = { message: text.slice(0, 300) };
  }
  return { status: res.status, body };
}

/** Drop fields that say who touched a block, not what it says. */
function trimBlock(b: Json): Json {
  const { object: _o, parent: _p, created_by: _c, last_edited_by: _l, request_id: _r, ...rest } = b;
  return rest;
}

/** Read a page's full block tree. 429/5xx throw so the step retries; any
 *  other failure (404 not shared, 400) comes back as an error to report. */
async function readBlockTree(pageId: string): Promise<PageRead> {
  let apiCalls = 0;
  const readChildren = async (blockId: string): Promise<BlockNode[] | string> => {
    const nodes: BlockNode[] = [];
    let cursor: string | null = null;
    do {
      const qs = `page_size=100${cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : ""}`;
      const { status, body } = await notionGet(`/blocks/${blockId}/children?${qs}`);
      apiCalls++;
      if (status !== 200) return `Notion ${status}: ${String(body.message ?? "").slice(0, 300)}`;
      for (const raw of (body.results as Json[] | undefined) ?? []) {
        const node: BlockNode = { block: trimBlock(raw), children: [] };
        if (raw.has_children === true && !NO_RECURSE.has(String(raw.type))) {
          const kids = await readChildren(String(raw.id));
          if (typeof kids === "string") return kids;
          node.children = kids;
        }
        nodes.push(node);
      }
      cursor = body.has_more === true && typeof body.next_cursor === "string" ? body.next_cursor : null;
    } while (cursor);
    return nodes;
  };
  const tree = await readChildren(pageId);
  if (typeof tree === "string") return { ok: false, error: tree, apiCalls };
  return { ok: true, blocks: tree, apiCalls };
}

// ---------------------------------------------------------------- markdown

/** Notion's own markdown export of the page, stored verbatim: the same text
 *  agreement-send-for-signing turns into a contract. A truncated export or
 *  blocks Notion could not export count as a failed page, never a quiet gap. */
async function readMarkdown(pageId: string): Promise<{ ok: true; markdown: string } | { ok: false; error: string }> {
  // v2 since 2026-12-04 (PR #345); v1 is being retired on every API version.
  const { status, body } = await notionGet(`/pages/${pageId}/markdown?markdown_version=v2`);
  if (status !== 200) return { ok: false, error: `Notion ${status}: ${String(body.message ?? "").slice(0, 300)}` };
  if (body.truncated === true) return { ok: false, error: "Notion's markdown export was truncated" };
  const unknown = Array.isArray(body.unknown_block_ids) ? body.unknown_block_ids : [];
  if (unknown.length) return { ok: false, error: `Notion could not export ${unknown.length} block(s): ${unknown.join(", ")}` };
  // v2 marks a block it can't export with an <unknown> tag and leaves it out of
  // unknown_block_ids, so check the text as well.
  const markdown = String(body.markdown ?? "");
  const placeholders = markdown.match(/<unknown\b[^>]*>/g) ?? [];
  if (placeholders.length) return { ok: false, error: `Notion could not export ${placeholders.length} block(s): ${placeholders.join(" ")}` };
  return { ok: true, markdown };
}

function pageUrl(id: string): string {
  return `https://www.notion.so/${id.replace(/-/g, "")}`;
}

// ---------------------------------------------------------------- Drive

async function uploadText(folderId: string, title: string, content: string): Promise<string | null> {
  const res = await sdk.runAction({
    appKey: DRIVE_APP_KEY,
    actionType: "write",
    actionKey: "newtxtfile",
    connection: DRIVE_CONNECTION,
    inputs: { drive: "", folder: folderId, title, file: content, convert: false },
  });
  const first = (res.data as Json[] | undefined)?.[0];
  return typeof first?.id === "string" ? first.id : null;
}

/** One page: read its block tree, then upload the JSON and markdown files.
 *  Takes ctx so the step ids can carry the page index (the publish analyzer
 *  wants string literals in the workflow body). */
async function exportPage(
  ctx: DurableContext,
  index: number,
  page: ExportPage,
  folderId: string | null,
  exportDate: string,
): Promise<{ name: string; ok: boolean; error?: string; blocks?: number; apiCalls: number; files: number }> {
  const read = await ctx.step(`read-page-${index}`, async () => readBlockTree(page.id));
  if (!read.ok) {
    console.log(`FAILED ${page.name}: ${read.error}`);
    return { name: page.name, ok: false, error: read.error, apiCalls: read.apiCalls, files: 0 };
  }
  const md = await ctx.step(`read-markdown-${index}`, async () => readMarkdown(page.id));
  if (!md.ok) {
    console.log(`FAILED ${page.name}: ${md.error}`);
    return { name: page.name, ok: false, error: md.error, apiCalls: read.apiCalls + 1, files: 0 };
  }

  const header = `Source: ${pageUrl(page.id)} · ${page.kind === "template" ? "Agreement Pipeline template" : "Notion page"} · exported ${exportDate} by legal-template-quarterly-export`;
  const markdown = `<!-- ${header} -->\n\n${md.markdown}\n`;
  const json = JSON.stringify(
    { source: { name: page.name, id: page.id, url: pageUrl(page.id), kind: page.kind }, exported: exportDate, notion_version: NOTION_VERSION, blocks: read.blocks },
    null,
    2,
  );

  if (folderId === null) {
    console.log(`dry run ${page.name}: ${read.blocks.length} top-level blocks, ${markdown.length} chars markdown, ${json.length} chars json`);
    return { name: page.name, ok: true, blocks: read.blocks.length, apiCalls: read.apiCalls + 1, files: 0 };
  }

  await ctx.step(`upload-markdown-${index}`, async () => uploadText(folderId, `${page.name}.md`, markdown));
  await ctx.step(`upload-json-${index}`, async () => uploadText(folderId, `${page.name}.json`, json));
  console.log(`exported ${page.name}: ${read.blocks.length} top-level blocks`);
  return { name: page.name, ok: true, blocks: read.blocks.length, apiCalls: read.apiCalls + 1, files: 2 };
}

// ---------------------------------------------------------------- workflow

export default defineDurable("legal-template-quarterly-export", async (ctx, rawInput) => {
  const { force, dryRun } = readFlags(rawInput);

  const nowMs = await ctx.step("read-clock", async () => Date.now());
  const exportDate = isoDateFromEpochMs(nowMs + LOCAL_OFFSET_MS);
  const month = Number(exportDate.slice(5, 7));

  if (!force && !EXPORT_MONTHS.includes(month)) {
    console.log(`skip: ${exportDate} is not in an export month (${EXPORT_MONTHS.join(", ")})`);
    return { skipped: "not-an-export-month", date: exportDate };
  }

  const templates = await ctx.step("list-pipeline-templates", async () => {
    const found: Array<{ name: string; id: string }> = [];
    let cursor: string | null = null;
    do {
      const qs = cursor ? `?start_cursor=${encodeURIComponent(cursor)}` : "";
      const { status, body } = await notionGet(`/data_sources/${AGREEMENT_PIPELINE_DATA_SOURCE}/templates${qs}`);
      if (status !== 200) {
        throw new Error(`Notion ${status} listing Agreement Pipeline templates: ${String(body.message ?? "")}`);
      }
      for (const t of (body.templates as Json[] | undefined) ?? []) {
        if (typeof t.id === "string") found.push({ name: String(t.name ?? t.id), id: t.id });
      }
      cursor = body.has_more === true && typeof body.next_cursor === "string" ? body.next_cursor : null;
    } while (cursor);
    return found;
  });
  if (templates.length === 0) {
    throw new Error("Agreement Pipeline returned no page templates; refusing to write an empty snapshot");
  }

  const pages: ExportPage[] = [
    ...templates.map((t) => ({ ...t, kind: "template" as const })),
    ...FIXED_PAGES.map((p) => ({ ...p, kind: "page" as const })),
  ];

  let folderId: string | null = null;
  if (!dryRun) {
    const folder = await ctx.step("create-dated-folder", async () =>
      sdk.runAction({
        appKey: DRIVE_APP_KEY,
        actionType: "write",
        actionKey: "folder",
        connection: DRIVE_CONNECTION,
        inputs: { drive: "", folder: ARCHIVE_FOLDER_ID, title: exportDate },
      }),
    );
    const id = (folder.data as Json[] | undefined)?.[0]?.id;
    if (typeof id !== "string") throw new Error(`Drive returned no folder id creating ${exportDate}`);
    folderId = id;
  }

  // Sequential, to stay well inside Notion's ~3 requests/second.
  const results = [];
  for (let i = 0; i < pages.length; i++) {
    results.push(await exportPage(ctx, i, pages[i], folderId, exportDate));
  }

  const failed = results.filter((r) => !r.ok);
  const summary = {
    date: exportDate,
    dryRun,
    folderId,
    folderUrl: folderId ? `https://drive.google.com/drive/folders/${folderId}` : null,
    pages: results.length,
    files: results.reduce((s, r) => s + r.files, 0),
    notionCalls: 1 + results.reduce((s, r) => s + r.apiCalls, 0),
    results,
  };
  console.log(JSON.stringify(summary));

  // Everything readable is already in Drive; now make the gaps loud.
  if (failed.length > 0) {
    throw new Error(
      `Exported ${results.length - failed.length} of ${results.length} pages; could not read: ` +
        failed.map((f) => `${f.name} (${f.error})`).join("; ") +
        `. If Notion says 404, share that page with the Zapier integration.`,
    );
  }
  return summary;
});
