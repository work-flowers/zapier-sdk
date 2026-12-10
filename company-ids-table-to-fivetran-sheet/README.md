# company-ids-table-to-fivetran-sheet

> **Retired 2026-12-10, disabled on Zapier.** Nothing used the BigQuery copy of
> this tab (`google_sheets.company_ids`) apart from the `bq-sync` Worker's
> hand-run proof of concept, last run 3 July. The Fivetran connector that loaded
> the tab (`speckled_jack`) was paused the same day. Anything that needs company
> ids should read `[Table] Company IDs` (`01JM8PH8YM93A482M8BFZ6WKW6`) directly.
> The code is kept for reference only.

Weekly schedule trigger → clear and rewrite the **"Company IDs"** tab of the
**Fivetran Sync Jobs** spreadsheet from every row of **[Table] Company IDs**.
That tab is what Fivetran syncs into the warehouse.

Migration of the classic Zap **"Refresh Company IDs Table in Fivetran Sheet"**.

- **Workflow ID:** `01a028c6-fd9e-7720-bb75-e2acd7ffc4dc` (account-visible)
- **Trigger:** Schedule by Zapier `everyWeek`, Sundays at 12:00 AM
  Asia/Singapore (the account timezone — no override needed). No connection, no
  external URL.
- **Spreadsheet:** `1PzAG_XWwwmxFKo2LW9S8sJAnp8QVGndsnVhrSL8iQbo`, tab
  **"Company IDs"** (gid `288457717`), on the Work.Flowers HQ shared drive.
- **Table:** `01JM8PH8YM93A482M8BFZ6WKW6` — **read only**, owned by
  [`notion-companies-to-zapier-table`](../notion-companies-to-zapier-table/).
- **Editor:** <https://zapier.com/durables-editor/01a028c6-fd9e-7720-bb75-e2acd7ffc4dc>

## Workflow

```mermaid
flowchart TD
    A["Schedule: Sundays 00:00 SGT"] --> B["Read ALL of [Table] Company IDs<br/>(Notion Page ID set) — free, paginated"]
    B --> C{"Any rows?"}
    C -- no --> E1(["Throw — refuse to blank the tab"])
    C -- yes --> D["Sheets values:clear<br/>'Company IDs'!A2:L"]
    D --> F["Sheets values:append at A1<br/>all rows, columns A-J"]
    F --> G{"updatedRows == rows read?"}
    G -- no --> E2(["Throw — tab is incomplete"])
    G -- yes --> H(["Done"])
```

Columns, in header order, are declared as `COLUMNS` in
[`workflow.ts`](workflow.ts): `tables_record_id` (the Table's own record id),
then Harvest Client ID, Google Drive Folder ID, Company Name, Slack Channel ID,
Domain, Slack Channel Is Archived, Notion Company ID, Notion Page ID, Xero
Contact ID. Linear Customer ID and Linear Team ID were dropped on 2026-12-10
when Linear was retired; their old `google_sheets.company_ids` columns in
BigQuery stay but stop being filled (nothing in BigQuery read them).

## What changed vs the classic Zap

- **The delete range is no longer wrong.** The classic Zap computed
  `2-(N+1)` where `N` was the count of the *new* data, then appended. When the
  Table shrank, orphan rows survived below the new data; when it grew, it
  deleted rows it was about to rewrite. The durable clears the tab outright, so
  the tab always matches the Table exactly.
- **The sheet can grow.** `values:append` extends the grid when the Table has
  outgrown it. The classic row-add path did not, and a plain `values.update`
  would have been rejected at the grid boundary.
- **An empty read aborts instead of wiping.** The mirror is never legitimately
  empty, so zero rows means the read failed — and blanking Fivetran's source on
  a failed read is exactly the mistake the "never blank what you failed to read"
  rule exists to stop.
- **A short write is caught.** The run throws if Sheets reports fewer written
  rows than were read, rather than leaving a silently truncated tab.
- **2 tasks instead of 4 steps.** Reading the Table goes through the SDK Tables
  API, which is free; only the two Sheets calls cost anything.

## Maintainer notes

- **The tab title is a contract.** The Sheets values API only accepts A1
  notation, so the workflow addresses the tab by name (`Company IDs`), not gid.
  Renaming it breaks this workflow — and Fivetran's own configuration.
- **The header row is a Google Sheets *table* header, and it is maintained by
  hand.** Row 1 heads "Table1" (A1:J1031). Never clear or overwrite it from the
  workflow: on 2026-12-10 a version that cleared `A1:L` to rewrite the header
  from code made Sheets rename every column `Column 1`..`Column 12`, and
  `:append` then wrote the new header and data *below* the table (row 1032),
  so Fivetran would have loaded twelve new `column_n` columns. It was undone
  by hand the same day (table resized to A:J and renamed, stray header
  cleared) and the workflow went back to clearing `A2:L`. To change the
  layout, edit `COLUMNS` and the table's columns (Data → Table, or a
  `updateTable` batchUpdate) in the same change.
- Data rows start below the table (row 1032 or 1033), not at row 2: `:append`
  anchors after the table's range. Fivetran reads the `companyIds` named range
  (columns A:L) and skips blank rows, so this is harmless.
- The clear reaches column L (`CLEAR_THROUGH_COLUMN`), the named range's width,
  so a column dropped from `COLUMNS` is wiped rather than left stale. Don't
  push it past the tab's grid (18 columns): Sheets rejects a range outside it.
- Sheets calls go through `GoogleSheetsV2CLIAPI` write `_zap_raw_request`
  (API Request (Beta)) rather than `sdk.fetch`, so they keep the connection's
  auth and Zapier's audit trail — see the raw-request note in `CLAUDE.md`.
- The whole refresh is **one** `ctx.step` on purpose: the ~1,000-row payload is
  never checkpointed, only the summary is, and a retry redoes the full refresh,
  which is idempotent because the Table is the source of truth.
- Link fields arrive as `{ link }` objects and booleans as real booleans; both
  are flattened to the strings the tab already holds (`TRUE`/`FALSE`).

## Cutover

**Complete as of 2026-08-22.** The classic Zap **"Refresh Company IDs Table in
Fivetran Sheet"** was disabled and this durable enabled the same day. The
disable is **not machine-verifiable** — classic Zaps are exposed by neither
the SDK CLI nor the MCP connector — so it rests on Dennis's confirmation.
Verified on this side: `enabled: true` with the trigger `status: active` and
no trigger error.

The first scheduled run is the coming **Sunday at 00:00 Asia/Singapore**.
Nothing happens before then — if the tab needs refreshing sooner, `trigger-
workflow` it by hand; the refresh is idempotent.

## Testing

Not yet run. A run rewrites the production tab from the Table, so it is
idempotent and safe to trigger manually once the workflow exists
(`trigger-workflow <workflow_id>`), then check the tab's row count against the
Table. Read-only verification done so far: the tab's header and A-L layout, and
the Sheets `_zap_raw_request` GET path, were both confirmed against the live
spreadsheet.
