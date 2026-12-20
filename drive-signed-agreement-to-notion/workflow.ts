// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/drive-signed-agreement-to-notion
import { defineDurable } from "@zapier/zapier-durable";
import { createZapierSdk } from "@zapier/zapier-sdk";
import { z } from "zod";

const sdk = createZapierSdk();

// --- Bindings --------------------------------------------------------------
// Connection aliases are resolved at run/publish time via --connections.
// Google Drive is bound only on the TRIGGER (publish --trigger
// authentication_id, which polls the folder). The code no longer renames the
// file, so no `gdrive` connection alias is needed here.
const NOTION_APP_KEY = "NotionCLIAPI";
const NOTION_CONNECTION = "notion_wf";

/** "Signed Legal Agreements" data source. */
const AGREEMENTS_DS = "eb0a6e70-5cf7-4817-8140-d0e44d3ec396";

// The Google Drive "New File in Folder" trigger delivers a file object.
// Accept anything and extract defensively.
const InputSchema = z.unknown();

// --- Pure helpers ----------------------------------------------------------

function normalizeInput(rawInput: unknown): unknown {
  // The trigger pipeline can deliver input double-encoded (a JSON string of a
  // JSON string), while run-durable delivers it single-encoded. Parse until we
  // reach a non-string, or stop on parse failure.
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

function firstString(...vals: unknown[]): string | null {
  for (const v of vals) {
    if (typeof v === "string" && v.trim() !== "") return v.trim();
    if (typeof v === "number") return String(v);
  }
  return null;
}

/** First item of a runAction result ({ data: [...] } or a bare array). */
function firstResult(res: any): any {
  if (!res) return null;
  if (Array.isArray(res)) return res[0] ?? null;
  if (Array.isArray(res.data)) return res.data[0] ?? null;
  return res.data ?? res;
}

/** Extract the trigger's file fields. `alternateLink` is the Drive UI URL the
 *  classic Zap wrote into the Notion `File Link` property — confirmed present
 *  on this trigger's live payload (a Drive API v2 field Zapier still surfaces
 *  under its legacy name), with `webViewLink` accepted as a fallback. */
function extractFile(payload: unknown): {
  id: string;
  title: string;
  mimeType: string;
  fileRef: string;
  driveLink: string | null;
  trashed: boolean;
} | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as Record<string, any>;
  const id = firstString(p.id, p.fileId);
  const fileRef = firstString(p.file);
  if (!id || !fileRef) return null;
  return {
    id,
    title: firstString(p.title, p.name, p.originalFilename) ?? "(untitled)",
    mimeType: (firstString(p.mimeType) ?? "").toLowerCase(),
    fileRef,
    driveLink: firstString(p.alternateLink, p.webViewLink),
    trashed: Boolean(p.labels?.trashed || p.explicitlyTrashed),
  };
}

/** Page title: the file name as it arrived, minus its extension. The
 *  Agreement File Analyzer agent renames both the page and the Drive file
 *  once it has read the document, and matches the Agreement Pipeline row on
 *  any `AGR-###` the original name carries (eSignatures names signed PDFs
 *  after the contract title, which carries it), so keep that name intact. */
function initialPageTitle(title: string): string {
  return title.replace(/\.pdf$/i, "").trim() || title;
}

/**
 * Create a Notion data source item, applying the data source's DEFAULT
 * TEMPLATE when one exists (repo rule 5), so an automation-created page looks
 * like a hand-made one. Copied from luma-guest-registered-to-event-attendance
 * — see that file for the two constraints this works around (a
 * `template_mode: "default"` throws when no default template is configured,
 * caught inside the step; a template and inline `content` are mutually
 * exclusive, so body content — unused by this Zap — would need a second call).
 */
async function createItemWithTemplate(
  ctx: any,
  stepPrefix: string,
  datasource: string,
  props: Record<string, unknown>,
): Promise<{ pageId: string | null; usedTemplate: boolean }> {
  const created = await ctx.step(`${stepPrefix}-create`, async () => {
    const inputs = { datasource, ...props };
    try {
      const res = await sdk.runAction({
        appKey: NOTION_APP_KEY,
        actionType: "write",
        actionKey: "create_database_item",
        connection: NOTION_CONNECTION,
        inputs: { ...inputs, template_mode: "default" },
      });
      return { res, usedTemplate: true };
    } catch (err) {
      const msg = String((err as Error)?.message ?? err);
      if (!/no default template/i.test(msg)) throw err;
      const res = await sdk.runAction({
        appKey: NOTION_APP_KEY,
        actionType: "write",
        actionKey: "create_database_item",
        connection: NOTION_CONNECTION,
        inputs,
      });
      return { res, usedTemplate: false };
    }
  });

  const pageId: string | null = firstResult(created?.res)?.id ?? null;
  return { pageId, usedTemplate: Boolean(created?.usedTemplate) };
}

// --- Workflow ----------------------------------------------------------------
// Files the PDF into Notion and nothing more: a page titled with the original
// file name, the Drive link, and the file itself attached. The Agreement File
// Analyzer Custom Agent (triggered on new pages in this data source) reads the
// attachment, fills every property, links the pipeline row, moves the file to
// the deal's folder and renames both the page and the Drive file. This Zap
// used to extract counterparty/signed date with AI and rename the file first;
// both were redundant with the agent and were removed (see the README).
const workflow = defineDurable<Record<string, unknown>, unknown>(
  "drive-signed-agreement-to-notion",
  async (ctx, rawInput) => {
    const file = extractFile(InputSchema.parse(normalizeInput(rawInput)));
    if (!file) {
      console.log("skipping: no file in payload (empty/test delivery)");
      return { skipped: true, reason: "no file in payload" };
    }
    if (file.trashed) {
      console.log(`skipping ${file.title}: file is in the trash`);
      return { skipped: true, reason: "file is in the trash", file: file.title };
    }
    if (!file.mimeType.includes("application/pdf")) {
      console.log(`skipping ${file.title}: not a PDF (${file.mimeType || "unknown"})`);
      return { skipped: true, reason: `not a PDF (${file.mimeType || "unknown"})`, file: file.title };
    }

    const agreementName = initialPageTitle(file.title);

    // Create the Notion page — title, Drive link, and the file itself.
    // Everything else is left for the Agreement File Analyzer agent.
    const createInputs: Record<string, unknown> = {
      "properties|||Agreement Name|||title": agreementName,
    };
    if (file.driveLink) createInputs["properties|||File Link|||url"] = file.driveLink;

    const createdPage = await createItemWithTemplate(ctx, "agreement", AGREEMENTS_DS, createInputs);
    if (!createdPage.pageId) {
      throw new Error("Notion page creation returned no page id");
    }

    await ctx.step("attach-file-to-page", async () =>
      sdk.runAction({
        appKey: NOTION_APP_KEY,
        actionType: "write",
        actionKey: "upload_file_to_page_block",
        connection: NOTION_CONNECTION,
        inputs: { page_id: createdPage.pageId, file: file.fileRef },
      }),
    );

    return {
      file: file.title,
      agreementName,
      notionPageId: createdPage.pageId,
      usedTemplate: createdPage.usedTemplate,
    };
  },
);

export default workflow;
