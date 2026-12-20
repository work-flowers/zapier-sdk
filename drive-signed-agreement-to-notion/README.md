# Drive Signed Agreement → Notion

Durable workflow, trigger **Google Drive "New File in Folder"** on the **Signed Agreements** folder
(`1-1HCfTIdnngXv_1fhUHuPpjI6Nupk7-K`). It files each signed PDF into the **Signed Agreement Register**
Notion data source: a page titled with the original file name (minus `.pdf`), the Drive link in
`File Link`, and the PDF attached to the page. Nothing more.

The **Agreement File Analyzer** Notion Custom Agent (agent `3b291b07-11ac-807b-8f31-0092f5ee6aae`,
triggered on new pages in this data source) does the rest: it reads the attached PDF, fills every
property, links the Agreement Pipeline row, moves the file to the deal's Drive folder, renames the
page and the Drive file to `YYYY-MM-DD — Counterparty — Document type — Description`, and ticks
`Enriched`. Its instructions are read and changed through Dennis's personal Notion AI.

```mermaid
flowchart TD
    T["📄 Google Drive: New File in Folder<br/><i>Signed Agreements</i>"] --> G{"PDF? not trashed?"}
    G -- no --> X["⏹ skip"]
    G -- yes --> C["Create Notion page<br/>Signed Agreement Register<br/>title = original file name + File Link"]
    C --> U["Attach the PDF to the page"]
    U --> N["🔔 Agreement File Analyzer agent<br/>reads the PDF, fills properties,<br/>links pipeline row, renames page + Drive file"]
```

## Cost

**Runs:** one per file dropped into Signed Agreements, about 10 a month (BigQuery
`run_task_estimate`: 12 runs from 2026-11-26 to 2026-12-20).

| Path | Tasks |
|---|---|
| Skip: not a PDF, or trashed | 0 |
| Agreement: Notion create (the `template_mode: "default"` attempt fails, which is free, then the plain create), attach the PDF | 2 |

So ~20 tasks a month. The agent runs on Notion credits, but its rename and move go through the
`gdrive-tools` Worker, which calls Google Drive via Zapier.

## Why the AI extraction and Drive rename were removed (2026-12-20)

Until 2026-12-20 this Zap also ran `extract-agreement-fields` (AI by Zapier, `standard/auto`) to get
the counterparty and signed date, a `today` step for a fallback date, and `rename-drive-file`, then
titled the page `<signed date> <counterparty>`. The agent was already renaming both the page and the
Drive file to its own richer convention, so those two paid calls were thrown away on every run. The
early rename also replaced the file name eSignatures gives signed PDFs, which is the contract title
set by [`agreement-send-for-signing`](../agreement-send-for-signing/) and carries the `AGR-###` the
agent matches pipeline rows on (for example `20261217 - Project Addendum - Beaver Guild (AGR-34) -
Nasri Nasir - Dennis Chiuten.pdf`). Removing them cut a run from 4 paid calls to 2 and deleted the
AI prompt file.

The PDF stays attached rather than embedded as a Drive link: the agent reads the uploaded file, and
it has no tool that reads Drive file contents.

If the agent fails on a page (two rows created 2026-11-30 were never enriched), the page and file
keep their original names.

## History

The sections below describe the earlier versions and are kept for context.

### Why the scope was cut down

The classic Zap's single AI call extracted 9 fields (currency, amount, counterparty, effective date,
end date, agreement type, signatory emails, signed date, a free-text summary) and fanned out into a
Zapier Table lookup, a branch on whether a signatory email resolved to a Contact, and two near-duplicate
`create_database_item` calls (one with a `Signatory` relation, one without — the second, node `11` in the
export, predates a schema change and was already dead code). Dennis asked to keep this migration to
exactly what's needed to **file** the document — rename it and get it into Notion with the source file
attached — and hand the rest to a Notion-side agent that can iterate on extraction independently of this
workflow's publish cycle.

**Agreement Type classification was tried and then dropped.** An earlier version of this workflow also
extracted Agreement Type (first against the classic Zap's narrow 4-option set, then against a consolidated
9-category taxonomy proposed and refined with Dennis). It was never actually written to a Notion property —
this workflow only ever set `Agreement Name` and `File Link` — so it was purely for the file/page name.
Dennis asked to drop the classification step entirely rather than keep an AI call whose only output fed a
naming convenience; the rename and the Notion title now use just `<signed date> <counterparty>`.

### The counterparty bug that was fixed

Real production evidence, pulled from 7 real documents already sitting in the live Signed Agreements
folder at build time — several of them repeatedly misidentified **Company Flow Pte. Ltd. (our own entity)**
as the counterparty:

| File | Old counterparty | Bug |
| --- | --- | --- |
| `20260308-Salary Revision March 2026 - ....pdf` | **Company Flow Pte. Ltd.** | wrong — that's us, and this is an internal-only document with no external counterparty at all |
| `CompanyFlowPteLtd__SCWInc_MNDA__NOV25.pdf` | **Company Flow Pte. Ltd** | wrong — actual counterparty is Secure Code Warrior |
| `Complete_with_Docusign_Notion_General_MNDA_(.pdf` | **Company Flow Pte. Ltd.** | wrong — actual counterparty is Notion |
| `...SOW Terrascope GTM Automation....pdf` | **`Terrascope GTM PA.pdf`** | the literal filename leaked into the field |

**Fix, validated against those same 7 documents** via the offline `run-action` harness (never through the
durable, so nothing was written except the one live-validation run below):

| Document | Old (wrong) | New | Verdict |
| --- | --- | --- | --- |
| `20260308-Salary Revision March 2026...pdf` | Company Flow Pte. Ltd. | **empty string** | fixed — internal doc, no counterparty |
| `CompanyFlowPteLtd__SCWInc_MNDA__NOV25.pdf` | Company Flow Pte. Ltd | **Secure Code Warrior Inc.** | fixed |
| `Complete_with_Docusign_Notion_General_MNDA_(.pdf` | Company Flow Pte. Ltd. | **Notion Labs, Inc.** | fixed |
| `...SOW Terrascope GTM Automation....pdf` | literal filename | **Seth Lee; Terrascope Pte. Ltd.** | fixed |
| `20260702-SUBCONTRACTING AGREEMENT...Lantern Labs....pdf` | correct, but padded with an explanatory aside about a tangential third party | **Lantern Labs Pte. Ltd.** only | cleaner |

The fix: an explicit exclusion list naming the company's own entity/aliases (`Company Flow Pte. Ltd.`,
`workFlowers`, `Work Flowers`, Dennis's name, his email), and an explicit instruction to return an empty
string — never a placeholder — for internal-only documents. `standard/auto` was sufficient throughout; no
tier upgrade was needed, matching the pattern already established in `drive-invoice-to-xero` and
`gmail-attachments-to-drive-by-type`.

### What this Zap does NOT do

- Does not classify Agreement Type, or extract Currency, Amount, Effective Date, End Date, Signatory Email
  Addresses, or write an `AI summary` / `Additional Notes` — a separate Notion agent, triggered on new pages
  in this data source, reads the attached PDF and fills those in.
- Does not look up or set the `Signatory` relation (the old Zap's Zapier Table lookup against
  `Signatory Email Addresses` is gone entirely).
- Does not apply the data source's default template — **"Signed Legal Agreements" has none configured**
  (confirmed live: `create_database_item` with `template_mode: "default"` threw "no default template", and
  the fallback create path was taken — see `usedTemplate: false` in the live run below). Per repo rule 5 the
  code still tries the template path first via the shared `createItemWithTemplate` helper, so nothing needs
  to change here if a default template is added in Notion later.

### Live validation

Run through the deployed durable (not a synthetic payload) against a real, previously-unfiled document —
`Terms and Conditions for pre-paid Talk Therapy Sessions.pdf`:

- Extracted: Counterparty `Talk Your Heart Out Pte Ltd`, signed date not stated on the document (fell back
  to the run date). *(This run predates dropping Agreement Type entirely — it also returned a Type value
  that was never written to Notion anyway.)*
- Drive file renamed; Notion page created with only `Agreement Name` and `File Link` set —
  `Counterparty`, `Currency`, `Amount`, dates, `Signatory`, `AI summary` all correctly left null/empty for
  the separate Notion agent to fill in.
- PDF attached to the page as a `pdf` block.
- `usedTemplate: false`, confirming no default template on this data source.

## Maintainer notes

- **Connections.** `gdrive` (Google Drive dennis@work.flowers) is bound in code because the workflow
  renames the file; it's also the trigger's own connection. `notion_wf` is the work.flowers workspace
  Notion connection — **never** the Knoxx connection, which cannot see this data source. AI by Zapier runs
  on built-in credentials, no connection.
- **No email/signatory resolution at all.** The classic Zap's `text_line_item` email-extraction Formatter
  step, its branch on "Signatory Emails Found", and its Zapier Table lookup against the email → Notion
  Contact Table are all gone — that responsibility moves entirely to the separate Notion agent, which reads
  the attached PDF directly rather than trusting an AI-extracted email string.
- **The classic Zap can be left as-is or turned off** — either is safe. Its trigger polls the same folder,
  but every downstream step was `paused: true` in the export, so there's no duplicate-processing risk from
  this durable being live alongside it.
- **Rename basis unified.** The classic Zap renamed the file using `Contract Signed Date` but titled the
  Notion page using `Effective Date` — two different dates for the same record. This workflow uses
  `Contract Signed Date` for both.
