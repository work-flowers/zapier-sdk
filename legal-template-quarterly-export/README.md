# legal-template-quarterly-export

Every quarter, copies workFlowers' legal templates from Notion into Google Drive, so the wording
of each template is kept for longer than Notion's 90-day page history (Business plan). Built in
TKT-1087, when the templates moved out of the `legal-templates` repo and into the **Agreement
Pipeline** database. It replaces a Claude scheduled task, which retyped each page through a model:
here the text in Drive is exactly what the Notion API returned, with no AI step.

- **Trigger:** Schedule by Zapier, the 1st of every month at 9:00 AM (account time,
  Asia/Singapore). Schedule has no quarterly option, so the workflow exports in **January, April,
  July and October** and skips the other months before any paid call.
- **What it exports:** every page template in Agreement Pipeline (listed at run time with
  `GET /v1/data_sources/{id}/templates`, so a new template is picked up with no code change), plus
  three fixed pages: the website **Master Services Agreement** and **Data Processing Addendum**
  (every SOW incorporates them "as in effect on the date of this SOW") and the **Legal Template
  Changelog**.
- **Where:** a new folder named `YYYY-MM-DD` inside **Finance and Legal / Legal Template Archive**
  on the shared drive. Never the **Signed Agreements** folder, which
  [`drive-signed-agreement-to-notion`](../drive-signed-agreement-to-notion/) watches.
- **Two files per page:**
  - `<name>.json`: the page's full block tree from `GET /v1/blocks/{id}/children`, read
    recursively. This is the exact record.
  - `<name>.md`: Notion's own markdown export (`GET /v1/pages/{id}/markdown`, Notion-flavored v2 since
    2026-12-04, so the first export after that diffs against the older format throughout), verbatim under a
    one-line source comment. It is the same text
    [`agreement-send-for-signing`](../agreement-send-for-signing/) turns into a contract.
- **A page it cannot read fails the run loudly**, after every readable page has been written. The
  error names each page and the Notion message. A 404 means the page is not shared with the
  Notion connection's *Zapier* integration: share it and run again with `{"force": true}`. A
  truncated markdown export, or blocks Notion could not export (listed, or an `<unknown>` tag in the text), also count as a failure.

```mermaid
flowchart TD
    T[Schedule: 1st of each month, 9:00 AM] --> C[read-clock]
    C --> M{January, April,<br/>July or October?<br/>or force}
    M -- no --> S[skip, free]
    M -- yes --> L[list-pipeline-templates<br/>Notion]
    L --> F[create-dated-folder<br/>Drive: YYYY-MM-DD]
    F --> P[for each template + MSA, DPA, changelog]
    P --> R[read-page-i<br/>block tree, recursive]
    R --> MD[read-markdown-i<br/>Notion markdown export]
    MD --> U1[upload-markdown-i<br/>name.md]
    U1 --> U2[upload-json-i<br/>name.json]
    U2 --> P
    P --> E{any page<br/>unreadable?}
    E -- yes --> X[throw: red run + alert]
    E -- no --> D[done]
```

## Manual runs

| Input | Does |
| --- | --- |
| `{"force": true}` | Exports now, whatever the month. Used for the baseline export. |
| `{"force": true, "dryRun": true}` | Reads every page and logs sizes; creates no folder and uploads nothing. |

`trigger-workflow <workflow-id> --input '<json>'`. A schedule tick carries neither flag, so it
takes the month-gated path. There is no catch URL, so nothing outside Zapier can start a run.

## Cost

About **4 export runs a year**, plus 8 skipped runs that cost nothing.

| Path | Tasks per run | Where the number comes from |
| --- | --- | --- |
| Skip (8 months a year) | 0 | Only the `read-clock` step runs; no app call. |
| Export (4 times a year) | ~64 | Measured on the 2026-11-30 baseline: 43 Notion calls (1 template list, 32 block reads, 10 markdown exports), 1 folder, 20 uploads. |

So roughly 260 tasks a year. Each extra template adds about 6.

## Testing

Tested 2026-11-30 with `run-durable`:

- **Dry run** (`{"force":true,"dryRun":true}`): all seven templates and the DPA read in full. The
  MSA and the changelog returned 404 (not yet shared with the Zapier integration), and the run
  failed with the message above after reading the rest, as designed. Each journaled page tree is
  40 to 100 KB.
- **Live run** (`{"force":true}`, after the MSA and changelog were shared with the integration):
  the baseline export, folder `2026-11-30`. All 10 pages and 20 files; 43 Notion calls. Every
  file's size in Drive matched the run's journaled Notion response byte for byte.

## Before changing it

- **Template list:** never hardcode template ids; the list call is what keeps new templates in.
- **Fixed pages:** if the MSA, DPA or changelog moves or is replaced, update `FIXED_PAGES` in
  [`workflow.ts`](workflow.ts) and `notion.fixed_pages` in [`zap.json`](zap.json).
- **Duplicates on retry:** the folder and upload steps are not idempotent. A step retried after an
  ambiguous failure can leave a second copy of a file in that run's folder. That is harmless in an
  archive, so it is accepted rather than guarded.
