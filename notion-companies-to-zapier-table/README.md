# notion-companies-to-zapier-table

Mirrors Notion **Companies** records into the company-ID Zapier Table (`01JM8PH8YM93A482M8BFZ6WKW6`), one row per company keyed on Notion Page ID. Since 2026-12-10 it reads the page from the event itself rather than from Notion, so a normal edit costs **0 tasks**.

**Status:** enabled on Zapier.

## What it does

Three deployments run the same `workflow.ts`:

| Deployment | Trigger | What sends to it |
| --- | --- | --- |
| `poll-updated` | Notion **Updated Properties in Data Source Item** on Companies, watching only the mirrored properties | Any edit to Company Name, Website or one of the six ID fields |
| `poll-new` | Notion **New Data Source Item** on Companies | A new company |
| `catch-hook` | Webhooks by Zapier catch hook (static hook code) | The restore forward from [`notion-page-deleted-to-zapier-tables`](../notion-page-deleted-to-zapier-tables/). The Companies DB automation also still posts here until it is turned off |

Each run builds the page's state from the event and does a guarded upsert into the table: creates on first sight (deduping racing creates deterministically on earliest ULID), updates only when the event's `last_edited_time` is not older than the stored one (so a stale event can never regress a newer write), skips no-op writes, and deletes the row when the page is archived/trashed. After a 20-second wait it re-reads the **row** (free) and re-applies its snapshot if an older event overwrote it.

### Why native Notion triggers, not the DB automation webhook

Moved 2026-12-10, the same day the webhook route shipped (PR 384). **A Notion database automation's webhook leaves out properties that have property-level permissions**, even when the Zapier integration is granted access to them. On Companies that is exactly the four external-ID fields (Harvest Client ID, Google Drive Folder ID, Slack Channel ID, Xero Contact ID), so every automation run fell back to a Notion read. The native trigger reads through the Zapier integration, and its item includes them. The trigger itself is free.

The trigger item flattens properties to plain values and **does not include the `ID` unique id**, so "Notion Company ID" can't be read from it directly. A formula property on Companies, **`ID Text`** = `format(prop("ID"))`, copies it into a value the item does carry (formulas arrive as `{"type": "string", "string": "…"}`), so a new company's row is created from the trigger item at 0 tasks. Without that property, or when it is empty, an update leaves the column as it is (it never changes) and creating a row reads the page once. **Don't rename or delete `ID Text`**: the run would silently go back to paying 1 task per new company.

### When it reads Notion (1 task each)

- **Creating a row** from a trigger item that has no usable `ID Text` value, to fill "Notion Company ID".
- **A restore forwarded by `notion-page-deleted-to-zapier-tables`.** It sends only `{"data": {"id": …}}`.
- **An event missing a mirrored property or with an unexpected shape.** Rather than blank that column, the run reads Notion and logs the reason (`missing-properties: …`, `unexpected-shape: …`). Every DB-automation webhook lands here today.
- **Two edits in the same minute.** Notion's `last_edited_time` is minute-granular, so two events stamped with the same minute can't be ordered from the payload. When an event would change a row already stamped with its own minute, the run reads Notion and writes what Notion has now (`tie-…`), and the reconcile does the same if a same-minute write landed after this run's.

The run output reports `source` (`trigger`, `webhook` or `notion (<reason>)`) and `paidFetches`, the number of billed Notion reads it made.

An **empty ping of the catch URL skips cleanly** (`{skipped: "empty-payload"}`) instead of throwing — added 2026-08-14 (version `019fffbb`) after editing the Notion automation produced a `{"querystring":{}}` test ping that failed a run with an error alert (run `019fffb5-6e2a`, the exact alert-fatigue failure the repo's *skip, never throw* rule exists to prevent). A payload with content but no page id still throws loudly.

Mirrored columns: Company Name, Notion Company ID, Domain (from Website), and the external-ID fields (Harvest Client ID, Google Drive Folder ID, Slack Channel ID, Xero Contact ID). "Slack Channel Is Archived" is deliberately not managed here. Linear Customer ID and Linear Team ID were dropped on 2026-12-10 when Linear was retired: they are no longer watched or written.

## Workflow

```mermaid
flowchart TD
    A1["Notion trigger: updated company<br/>(mirrored properties only)"] --> P
    A2["Notion trigger: new company"] --> P
    A3["Catch hook: restore forward /<br/>DB automation webhook"] --> P
    P{"Empty ping?"} -- yes --> P1(["Skip: empty-payload"])
    P -- no --> B["Extract + normalize page id"]
    B --> C{"Event carries every<br/>mirrored property?"}
    C -- yes --> S["Snapshot from the event (free)"]
    C -- "no (restore, webhook)" --> F["Read page from Notion (1 task)"] --> S
    S --> D{"previewOnly flag?"}
    D -- yes --> E(["Return snapshot — no writes"])
    D -- no --> U["Guarded upsert: archive-delete / create + dedupe /<br/>update unless stale or unchanged"]
    U --> N{"New row from a<br/>trigger item?"}
    N -- "yes, no ID Text" --> N1["Read page from Notion (1 task)<br/>for the Company ID, then create"] --> K
    N -- no --> T{"Would change a row stamped<br/>with the same minute?"}
    T -- yes --> T1["Read page from Notion (1 task),<br/>write what Notion has"] --> K
    T -- no --> K
    K["Wait 20s (race window)"] --> L["Re-read the row (free):<br/>newer present → done; older → re-apply;<br/>same minute but different → read Notion (1 task)"]
    L --> M(["Return outcome, reconcile, source, paidFetches"])
```

## Trigger

See the deployments table above. The two Notion triggers are instant (Notion webhooks, not polling, despite the `poll-` deployment names) on the work.flowers connection (`notion_wf`); runs start within about 30-45 seconds of the edit, and the trigger is free. The catch hook keeps its static hook code, so the URL the restore forward posts to is unchanged. Input flag `previewOnly: true` returns the snapshot without writing.

**Cutover (manual, after the PR merges):** once the two Notion deployments show runs, turn off the Companies DB automation that posts to the catch URL. Until then a company edit runs the Zap twice, and the automation's run costs a Notion read.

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

About 2 to 5 runs a day (one per Companies edit or creation; 50 runs from 2026-12-02 to 2026-12-10 in run history). An edit or a new company: **0 tasks** (trigger snapshot, Table calls only). A restore or a same-minute edit: 1 task. Empty pings: 0. From 2026-12-10 to 2026-12-12, before `ID Text`, 9 real runs cost 6 tasks: 5 new companies at 1 each and one same-minute edit (an edit within a minute of its company's creation). Before 2026-12-10 every run cost 2 tasks; on the DB-automation webhook alone it was 1.

## Maintainer notes

- Connection alias `notion_wf` (Notion, work.flowers workspace); Notion API version `2026-12-01` via `sdk.fetch`.
- **History:** originally managed in the personal `denchiuten/notion-companies-hub` repo by mistake; adopted into this repo 2026-07-23. ~~The *deployed* version's header comment and workflow description still point at the old repo~~ — both fixed at the 2026-08-14 republish (version `019fffbb`); deployed source now round-trips byte-identical with this repo.
- Domain is a link field in the table: Zapier Tables normalizes bare domains to `https://`, so comparisons are scheme-insensitive; empty Website leaves the stored Domain untouched.
- The reconcile pass gives the same end-state guarantee as a Delay-queue serialized on page_id, without the queue. Since 2026-12-10 it compares against the table row instead of re-reading Notion, and reads Notion only on a same-minute conflict.
- **Notion DB automation webhooks omit permission-restricted properties** (verified 2026-12-10 on this database). Don't move this Zap back to the automation unless the four ID fields lose their property-level permissions.
