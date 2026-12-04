# notion-project-to-harvest-client-project

Notion **Projects** "Create Harvest Project" button → make sure the linked Company has a Harvest client, then create the Harvest project for it and record the mapping in the **Harvest Projects (New)** Zapier Table.

**Status:** ✅ enabled on Zapier since 2026-08-07. It was created and published directly, outside this repo; the source here was pulled verbatim from the deployed version (`01a2102f`) on 2026-12-04.

Migration of the classic Zap **"Create Harvest Client / Project"**. The classic Zap tested a `Company` relation that only exists on Deals (it had been copied from a Deals Zap), while the Projects relation is `Companies`, so it never got past its "No Company linked" comment.

## Workflow

```mermaid
flowchart TD
    A["Catch hook<br/>(Notion button / automation POST)"] --> B{"Empty ping?"}
    B -- yes --> Z1(["skip: empty-payload"])
    B -- no --> C["Fetch the page from Notion"]
    C --> D{"Archived, or not<br/>a Projects page?"}
    D -- yes --> Z2(["skip: project-page-archived /<br/>not-a-projects-page"])
    D -- no --> E{"Companies relation set?"}
    E -- no --> F["Comment 'No Company linked.<br/>Please link and resubmit.'"] --> Z3(["skip: no-company-linked"])
    E -- yes --> G["Find the page's row in<br/>Harvest Projects (New) Table"]
    G --> H{"Row has a Harvest project id?"}
    H -- yes --> Z4(["skip: harvest-project-already-exists"])
    H -- no --> I["Fetch the Company page"]
    I --> J{"Harvest Client ID set?"}
    J -- no --> K["Harvest: create client"] --> L["Write Harvest Client ID<br/>back to the Company"] --> M
    J -- yes --> M["Harvest: create project<br/>(name, code = Notion Project ID)"]
    M --> N["Create or update the Table row<br/>(project_id, client_id, is_active, Name, Page ID)"]
    N --> O(["created"])
```

## Trigger

`WebHookCLIAPI` catch hook. External callers POST to `https://hooks.zapier.com/hooks/catch/20495893/1TpRZoVI55HiS2yZ/`, never the `trigger_url` in `zap.json`.

**Known problem (found 2026-12-04):** the only caller seen in the run history is a Notion automation on the **Deals** data source, not Projects. It fired for Sakana AI (2026-11-02), the TKT-1089 test deal (2026-11-27) and CarTimes (2026-12-04, when the deal went Closed Won). Each run fetched the Deal, found it wasn't a Projects page and finished with `skipped: not-a-projects-page`. A skip is a successful run, so no alert went out, and no Harvest client or project was created. Until the workflow accepts Deal pages, or the automation moves to Projects, Harvest setup for a won deal has to start from a Projects page.

To run it by hand, `run-durable` / `trigger-workflow` accept a bare page id or `{ "pageId": "…" }`. Add `"previewOnly": true` to resolve everything and report what it would create without writing anything.

## Maintainer notes

- Connections: `notion_wf` (work.flowers Notion) and `harvest_wf`.
- The Company page is the source of truth for **Harvest Client ID**; [`notion-companies-to-zapier-table`](../notion-companies-to-zapier-table/) mirrors it into the Company IDs Table, so this Zap doesn't write that Table.
- The Harvest Projects (New) Table is also written by [`harvest-new-project-to-zapier-table`](../harvest-new-project-to-zapier-table/) (keyed on project_id) and read by [`start-a-timer-from-notion-task`](../start-a-timer-from-notion-task/) on (Project Page ID, is_active).
- Every Harvest write is effectively permanent (a stray client or project has to be archived by hand). The id guards throw rather than continue when Harvest returns no id, so a retry can't duplicate a client.
- `zap.json` declares SDK `0.115.1` / durable `0.14.1` while the deployed version runs `0.95.0` / `0.12.4`: Zapier refuses publishes below SDK `0.107.0`, so the first republish from the repo moves it up.

## Cost

Human-paced, a few runs a month at most (one per new client project).

- **Created, new client:** 2 Notion reads + 1 Harvest client + 1 Notion write + 1 Harvest project = 5 tasks (Table calls are free).
- **Created, existing client:** 3 tasks.
- **No company linked:** 1 Notion read + 1 comment = 2 tasks.
- **Not a Projects page / already exists:** 1 task (the page fetch). An empty ping is free.
