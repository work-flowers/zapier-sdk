# notion-companies-to-zapier-table

Mirrors Notion **Companies** records into the company-ID Zapier Table (`01JM8PH8YM93A482M8BFZ6WKW6`), one row per company keyed on Notion Page ID. Since 2026-12-10 it reads the page from the webhook payload rather than from Notion, so a normal run costs **0 tasks**.

**Status:** enabled on Zapier.

## What it does

On any Companies-page webhook it builds the page's state from the payload itself: the Companies DB automation sends the full page object with **every property** (Dennis turned that on 2026-12-10). It then does a guarded upsert into the table: creates on first sight (deduping racing creates deterministically on earliest ULID), updates only when the payload's `last_edited_time` is not older than the stored one (so a stale event can never regress a newer write), skips no-op writes, and deletes the row when the page is archived/trashed. After a 20-second wait it re-reads the **row** (free) and re-applies its snapshot if an older event overwrote it.

### When it still reads Notion (1 task each)

The payload is used only when it is a full page object for the same page id, with `last_edited_time` and every property the mirror reads (`Company Name`, `ID`, `Website` and the six ID fields). Otherwise the run reads the page from Notion, as before:

- **A restore forwarded by [`notion-page-deleted-to-zapier-tables`](../notion-page-deleted-to-zapier-tables/).** It sends only `{"data": {"id": …}}`, so restores still work, at 1 task.
- **The automation stops sending a property.** Rather than blank that column, the run reads Notion and logs `missing-properties: …` (or `unexpected-shape: …` when a value isn't in the API's property shape). If those lines show up in run history, the automation's "include properties" setting has drifted.
- **Two edits in the same minute.** Notion's `last_edited_time` is minute-granular, so two events stamped with the same minute can't be ordered from the payload. When a payload would change a row already stamped with its own minute, the run reads Notion and writes what Notion has now (`tie-…`), and the reconcile does the same if a same-minute write landed after this run's. A run that only finds its own values in the row costs nothing.

The run output reports `source` (`payload` or `notion (<reason>)`) and `paidFetches`, the number of billed Notion reads it made.

**Why this is safe without the old re-fetch.** The old version never trusted the payload because the automation sent `"properties": {}`, so the page had to be read twice a run (up front and in the reconcile), 2 tasks a run. With the properties in the payload, the snapshot is what Notion had when the event fired, and ordering is handled by the `last_edited_time` guard plus the same-minute rule above.

An **empty ping of the catch URL skips cleanly** (`{skipped: "empty-payload"}`) instead of throwing — added 2026-08-14 (version `019fffbb`) after editing the Notion automation produced a `{"querystring":{}}` test ping that failed a run with an error alert (run `019fffb5-6e2a`, the exact alert-fatigue failure the repo's *skip, never throw* rule exists to prevent). A payload with content but no page id still throws loudly.

Mirrored columns: Company Name, Notion Company ID, Domain (from Website), and the external-ID fields (Harvest Client ID, Google Drive Folder ID, Slack Channel ID, Xero Contact ID, Linear Customer ID, Linear Team ID). "Slack Channel Is Archived" is deliberately not managed here.

## Workflow

```mermaid
flowchart TD
    A["Webhook from Notion Companies DB automation<br/>(hook_v2, static hook code, all properties)"] --> P{"Empty ping?"}
    P -- yes --> P1(["Skip: empty-payload"])
    P -- no --> B["Extract + normalize page id"]
    B --> C{"Payload is a full page<br/>with every mirrored property?"}
    C -- yes --> S["Snapshot from payload (free)"]
    C -- "no (restore forward, drift)" --> F["Read page from Notion (1 task)"] --> S
    S --> D{"previewOnly flag?"}
    D -- yes --> E(["Return snapshot — no writes"])
    D -- no --> U["Guarded upsert: archive-delete / create + dedupe /<br/>update unless stale or unchanged"]
    U --> T{"Would change a row stamped<br/>with the same minute?"}
    T -- yes --> T1["Read page from Notion (1 task),<br/>write what Notion has"] --> K
    T -- no --> K
    K["Wait 20s (race window)"] --> L["Re-read the row (free):<br/>newer present → done; older → re-apply;<br/>same minute but different → read Notion (1 task)"]
    L --> M(["Return outcome, reconcile, source, paidFetches"])
```

## Trigger

Webhooks by Zapier Catch Hook (`hook_v2`) with a static hook code — a Notion database automation on the Companies DB posts to the catch URL on create/update. Input flag `previewOnly: true` returns the snapshot without writing.

## Superseded classic Zaps (2026-08-14)

Two classic Zaps still writing to this Table are fully superseded by this mirror
and should be **turned off in the Zapier UI** (along with the Notion Companies
automations that feed them, if separate from this mirror's):

- **"Update Company IDs Table"** (Website updated → find-or-create by *Domain*
  `icontains` → update Domain/ID/Name) — the `icontains` domain match can hit
  the wrong row, and its create path mints rows this mirror then duplicates.
- **"Update Company Name from Notion in Zapier Table"** (Company Name updated →
  find-or-create by Page ID → update Name) — its create branch writes an
  **empty** Company Name (`new__data__f5: ""`) before the update step fixes it.

Both are unguarded racing writers against this mirror's guarded upsert. Evidence
they carry no residual value: all **575 of 575** rows are keyed on
`Notion Page ID` (verified 2026-08-14), so the legacy Domain-match path has
nothing left to reach, and every column they write is in this mirror's mirrored
set. Deletions are handled by
[`notion-page-deleted-to-zapier-tables`](../notion-page-deleted-to-zapier-tables/),
which also forwards company **restores** to this mirror's catch URL — a
`page.undeleted` fires no DB automation, so the forward is how the mirror learns
to re-create the row.

## Cost

About 2 to 5 runs a day (one per Companies edit or creation; 50 runs from 2026-12-02 to 2026-12-10 in run history). Main path: **0 tasks** (payload snapshot, Table calls only). A restore, a payload missing a property, or a same-minute edit adds 1 task each. Empty pings: 0. Before 2026-12-10 every run cost 2 tasks.

## Maintainer notes

- Connection alias `notion_wf` (Notion, work.flowers workspace); Notion API version `2026-12-01` via `sdk.fetch`.
- **History:** originally managed in the personal `denchiuten/notion-companies-hub` repo by mistake; adopted into this repo 2026-07-23. ~~The *deployed* version's header comment and workflow description still point at the old repo~~ — both fixed at the 2026-08-14 republish (version `019fffbb`); deployed source now round-trips byte-identical with this repo.
- Domain is a link field in the table: Zapier Tables normalizes bare domains to `https://`, so comparisons are scheme-insensitive; empty Website leaves the stored Domain untouched.
- The reconcile pass gives the same end-state guarantee as a Delay-queue serialized on page_id, without the queue. Since 2026-12-10 it compares against the table row instead of re-reading Notion, and reads Notion only on a same-minute conflict.
- **Don't turn off "include properties" in the Companies automation.** Nothing breaks if it is turned off, but every run then falls back to a Notion read and costs a task again.
