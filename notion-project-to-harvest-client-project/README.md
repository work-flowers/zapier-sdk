# notion-project-to-harvest-client-project

Notion **Projects** "Create Harvest Project" button → make sure the linked Company has a Harvest client, then create the Harvest project for it and record the mapping in the **Harvest Projects (New)** Zapier Table.

**Status:** ✅ enabled on Zapier since 2026-08-07. It was created and published directly, outside this repo; the source here was pulled verbatim from the deployed version (`01a2102f`) on 2026-12-04.

Migration of the classic Zap **"Create Harvest Client / Project"**. The classic Zap tested a `Company` relation that only exists on Deals (it had been copied from a Deals Zap), while the Projects relation is `Companies`, so it never got past its "No Company linked" comment.

## Workflow

```mermaid
flowchart TD
    A["Catch hook<br/>(Notion Projects automation / button POST)"] --> B{"Empty ping?"}
    B -- yes --> Z1(["skip: empty-payload"])
    B -- no --> C{"Payload carries the whole page?"}
    C -- yes --> D{"Archived, or not<br/>a Projects page?"}
    C -- "no (hand-run, bare id)" --> C2["Fetch the page from Notion"] --> D
    D -- yes --> Z2(["skip: project-page-archived /<br/>not-a-projects-page"])
    D -- no --> E{"Companies relation set?"}
    E -- no --> F["Comment 'No Company linked.<br/>Please link and resubmit.'"] --> Z3(["skip: no-company-linked"])
    E -- yes --> G["Find the page's row in<br/>Harvest Projects (New) Table"]
    G --> H{"Row has a Harvest project id?"}
    H -- yes --> Z4(["skip: harvest-project-already-exists"])
    H -- no --> I["Find the Company in the<br/>Company IDs Table"]
    I --> J{"Row has name and<br/>Harvest Client ID?"}
    J -- yes --> M
    J -- no --> I2["Fetch the Company page"] --> J2{"Harvest Client ID set?"}
    J2 -- yes --> M
    J2 -- no --> K["Harvest: create client"] --> L["Write Harvest Client ID<br/>back to the Company"] --> M
    M["Harvest: create project<br/>(name, code = Notion Project ID)"]
    M --> N["Create or update the Table row<br/>(project_id, client_id, is_active, Name, Page ID)"]
    N --> O(["created"])
```

## Trigger

`WebHookCLIAPI` catch hook. External callers POST to `https://hooks.zapier.com/hooks/catch/20495893/1TpRZoVI55HiS2yZ/`, never the `trigger_url` in `zap.json`.

- **Projects automation** (automation `36491b07-11ac-8014-831a-004deee1ac5b`): the real caller since 2026-12-04 (first success: CarTimes, WF-35). It sends the whole page under `data`, properties included.
- **Deals automation** (`26d91b07-11ac-80b9-a3fc-004ddefbe8c2`, on Closed Won): a leftover. Its runs end in `skipped: not-a-projects-page`, which since 2026-12-10 is decided from the payload's `parent` and costs nothing. Dennis can turn it off.

**The payload is trusted for the Project (since 2026-12-10).** The run reads `Project name`, `Project ID` (unique id) and `Companies` straight off `data.properties`, and reads the page from Notion only when the payload is not this page or lacks one of those three in the expected shape (a hand-run with a bare id, or an automation that stops sending properties). None of the three is permission-restricted, so the Notion automation sends them, unlike the external-ID fields on Companies.

**Why not a native Notion trigger** (the route `notion-companies-to-zapier-table` took): the native trigger item leaves out unique-id properties, so the Project ID used as the Harvest project code would still need a paid read. And a "Created/Updated item" trigger fires on any edit, while the automation fires only when a delivery project gets its Company.

To run it by hand, `run-durable` / `trigger-workflow` accept a bare page id or `{ "pageId": "…" }` (that path reads the page). Add `"previewOnly": true` to resolve everything and report what it would create without writing anything; the output names where the Project and the Company were read from.

## Maintainer notes

- Connections: `notion_wf` (work.flowers Notion) and `harvest_wf`.
- The Company page is the source of truth for **Harvest Client ID**; [`notion-companies-to-zapier-table`](../notion-companies-to-zapier-table/) mirrors it into the Company IDs Table (`01JM8PH8YM93A482M8BFZ6WKW6`), so this Zap doesn't write that Table. It does **read** it (free) for Company Name and Harvest Client ID. A row with both is used as is; anything less (no row yet, a mirror that hasn't caught up, no client id) reads the Company page before deciding, because "this company has no Harvest client" leads to a permanent client create and must come from Notion, not a mirror.
- The Harvest Projects (New) Table is also written by [`harvest-new-project-to-zapier-table`](../harvest-new-project-to-zapier-table/) (keyed on project_id) and read by [`start-a-timer-from-notion-task`](../start-a-timer-from-notion-task/) on (Project Page ID, is_active).
- Every Harvest write is effectively permanent (a stray client or project has to be archived by hand). The id guards throw rather than continue when Harvest returns no id, so a retry can't duplicate a client.
- `zap.json` declares SDK `0.115.1` / durable `0.14.1` while the deployed version runs `0.95.0` / `0.12.4`: Zapier refuses publishes below SDK `0.107.0`, so the first republish from the repo moves it up.

## Cost

Human-paced, a few runs a month at most (one per new client project). Table calls are free.

| Path | Before 2026-12-10 | Now |
| --- | --- | --- |
| Created, client already in Harvest | 3 (project read, company read, Harvest project) | **1** (Harvest project) |
| Created, new client | 5 | **4** (company read, Harvest client, Notion write-back, Harvest project) |
| No company linked | 2 | **1** (comment) |
| Already exists, or not a Projects page (Deals automation) | 1 | **0** |
| Empty ping | 0 | 0 |

A hand-run with a bare id adds 1 for the project read.
