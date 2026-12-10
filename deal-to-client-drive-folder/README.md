# deal-to-client-drive-folder

Deal webhook from Notion → create the client's Google Drive folder (named
after the company) under **Client Docs** in the Work.Flowers HQ shared drive,
write the folder id back to the Company, then save the client's **brand kit**
from [Logo.dev](https://logo.dev) into a `Brand Kit` sub-folder.

Migration of the classic Zap **"Create Google Drive Folder from Notion"**.
Supersedes the never-deployed
[`deal-won-set-up-client-workspace`](../deal-won-set-up-client-workspace/).

- **Workflow ID:** `019feb0a-9bff-7eed-9854-1759e13c9921` (account-visible)
- **Trigger:** Webhooks by Zapier catch hook —
  `https://hooks.zapier.com/hooks/catch/20495893/CpCVkwCvMa719a7BM/`
- **Editor:** <https://zapier.com/durables-editor/019feb0a-9bff-7eed-9854-1759e13c9921>

## Workflow

```mermaid
flowchart TD
    A["Notion Deals automation<br/>POSTs deal page to catch hook"] --> B{"Empty ping?"}
    B -- yes --> S1(["Skip — log only"])
    B -- no --> C{"Payload carries Deal Name<br/>and Company?"}
    C -- yes --> D{"Company relation set?"}
    C -- "no (bare id / hand-made POST)" --> C2["Fetch deal page"]
    C2 --> D
    D -- no --> S2(["Skip"])
    D -- yes --> E["Fetch company page"]
    E --> F{"Google Drive Folder ID<br/>already set?"}
    F -- yes --> S3(["Skip — folder exists"])
    F -- no --> G["Drive: create folder named after company<br/>in Client Docs (Work.Flowers HQ)"]
    G --> H["PATCH company:<br/>Google Drive Folder ID = folder id"]
    H --> I{"Website usable?"}
    I -- no --> R1(["Done — brandKit.skipped:<br/>no-website / unusable-website"])
    I -- yes --> J["logo.dev: GET /v2/brands?domain=…"]
    J -- "202 first crawl" --> W["wait 240s, look up once more"]
    W --> K
    J --> K{"Brand ready?"}
    K -- "not found / still indexing" --> R2(["Done — brandKit.skipped"])
    K -- yes --> L["Drive: create 'Brand Kit' sub-folder"]
    L --> M["Upload logo + brandmark (PNG),<br/>up to 3 social banners"]
    M --> N["Create '&lt;Company&gt; brand guide' Google Doc<br/>(description, colours, socials)"]
```

## Trigger and payload

Fired by a Notion **Deals database automation** whose body is Notion's
automation envelope (`{ source, data: { object: "page", id, properties } }`).
Every live run from 2026-10-13 to 2026-12-03 came from one automation
(`…cb5b0b80`) with no `user_id`, and the same automation fires
[`deal-to-client-slack-channel`](../deal-to-client-slack-channel/) in the same
minute through a second webhook action. Its trigger condition isn't readable
through the API; the runs (mostly deals at *Lead*, and three runs on one deal
in four minutes as its Company was set, cleared and set again) fit "a deal is
added or its Company is edited". Moving to a native Notion trigger would mean
moving both Zaps off that shared automation together, so it is left as a
separate decision; the catch hook is unchanged here.

Since 2026-12-10 the deal's `Deal Name` and `Company` relation are read **off
the payload** instead of re-fetching the deal page (one paid Notion read
saved per run). Neither property is permission-restricted, so the payload
always carries them. `dealFromPayload` requires both to be present, the
`data.id` to match, and the relation not to be truncated (`has_more`);
anything else (a bare page id, a hand-made POST, a property missing from the
payload) falls back to the Notion read rather than reading "missing" as
"empty". The Company page is still read, because its `Google Drive Folder ID`
guard and `Website` aren't in the deal payload, and a fresh read is what
keeps the guard safe when the automation fires twice in quick succession.

## Cost

About **4–5 runs a month** (9 live runs between 2026-10-13 and 2026-12-03).

| Path | Paid calls | Tasks |
| --- | --- | --- |
| Empty ping | none | 0 |
| Deal has no Company | none (payload only) | 0 |
| Folder already exists | Company read | 1 |
| Folder created, no brand kit | Company read, Drive folder, Notion PATCH, (logo.dev lookup) | 3–4 |
| Folder created with brand kit | the above, + 1 more lookup after a first crawl, Brand Kit folder, logo, brandmark, up to 3 banners, guide Doc | 7–12 |

Each path is one task cheaper than before 2026-12-10, when the deal page was
re-read on every run.

## Brand kit

Added 2026-10-19. After the client folder is created **and its id written
back**, the Zap looks the company's `Website` host up in the Logo.dev Brand API
and fills a `Brand Kit` sub-folder with:

| File | Source |
| --- | --- |
| `<Company> logo.png` | `logo` — square logo, re-requested as PNG at the source's own size, capped at 800px. The bare asset URL serves a **128px JPEG**, and `size` bounds the longest side with an 800px cap, so it is set explicitly but never above a raster source (no upscaling). A **vector** source (`is_vector`) reports only its viewBox — SCW's brandmark is "110×44" — so it is rendered at the full 800px |
| `<Company> brandmark.png` | `brandmark` — wordmark, same treatment. Logo.dev does not serve SVG downloads even when the source is vector |
| `<Company> social banner[ n].png` | up to 3 `social_banners`, skipping any whose etag matches the logo or brandmark (Logo.dev offered `alfalah.sg`'s logo as its banner) |
| `<Company> brand guide` (Google Doc) | name, description, colours (hex + rgb), social links, index date |

- **Only on the folder-creating path.** A company whose folder already exists
  is skipped at the guard as before, so existing clients get no kit, and a
  re-trigger never adds one.
- **Missing data is an outcome, not an error.** No `Website`, a `Website`
  that isn't a hostname, or a domain Logo.dev doesn't know returns
  `brandKit.skipped` and the run stays green — plenty of small clients aren't
  indexed. A first-ever lookup answers `202` while Logo.dev crawls; the Zap
  waits 240s (Logo.dev says a crawl settles within 300s) and asks once more.
- **A real API error throws** (bad key, plan gate, 5xx, a Drive failure). The
  client folder is already created and recorded by then, so the guard holds
  and no duplicate folder can result — but the kit then has to be added by
  hand, because a re-trigger stops at the folder guard.
- Asset URLs are signed and expire ~24h after the lookup, which is why the
  files are copied into Drive rather than linked.
- Lookups pass `nosubscribe=true`, so no Logo.dev webhook subscription is
  created per client.

## What changed vs the classic Zap

- **The idempotence guard reads the Notion page, not [Table] Company IDs** —
  the Table is a mirror of this same property (fed by
  [`notion-companies-to-zapier-table`](../notion-companies-to-zapier-table/)),
  so the page is fresher and already in hand. The find-or-create table row is
  gone; the mirror materialises it.
- **No write to the `Google Drive Folder` url property** — it is now a formula
  on Companies rendering the URL from `Google Drive Folder ID`.
- Empty-ping skip per repo convention (the classic Zap filtered on a rollup
  being non-empty, which also silently swallowed malformed events; a payload
  with content but no page id now throws).

## Testing

**Brand kit, 2026-10-19** — `run-durable` of a harness (this `workflow.ts`
with steps 1–5 replaced by fixed inputs, step 6 verbatim) writing into the
**real** Tannin Road client folder (`1rh7ZwVmNAMA9lra_ZTLFPWhC_2Ey_3L8`):

| Case | Result |
| --- | --- |
| `tanninroad.com.au`, not yet in Logo.dev's index | `202` → 240s wait → retry → ready. `Brand Kit` holds logo (192×192 PNG), one social banner (534×800 PNG), brand-guide Doc with description, 2 colours, 2 socials. No brandmark (Logo.dev has none for this brand) |
| First run of the above | Found two bugs, both fixed before the second run: the banner came out **85×128** (no `size` → 128px default) and the guide listed `#BC225C` twice (Logo.dev repeats colours). The first run's `Brand Kit` folder was moved to the Drive trash |
| Brand API, unknown domain | `404` → `brandKit.skipped: "brand-not-found"` (probed with `curl` through the connection) |

**Backfill, 2026-10-19** — same harness, run once per client with an open
deal (Lead → In signing) plus Sakana AI, Knoxx Business Group and Secure Code
Warrior, into each existing client folder: 11 kits created. Skipped: MY World
Preschool and Knoxx Innovations (no client folder), **MRT** (`mrt.com.au`
never finishes Logo.dev's first crawl — every lookup answers `202` again, so
the Zap's single retry correctly gives up green). Carousell's `carousell.sg`
does the same; it was backfilled from `carousell.com` (same brand) instead.
The backfill surfaced the vector-size and duplicate-banner bugs above; the
four affected kits (Knoxx, SCW, NUS, Masjid Al-Falah) were trashed and redone
with the fix.

Not exercised live: `no-website` / `unusable-website` (guard-only returns).

**Payload read, 2026-12-10** — `dealFromPayload` run offline against all nine
live payloads from 2026-10-13 to 2026-12-03: each produced the same deal name
and Company id the Notion read had (including the Arkida press with an empty
`Company`, which skips as `deal-has-no-company`). A payload with the
`Company` property removed, a bare `{ pageId }` and a plain id string all fall
back to the Notion read.

**Folder creation, 2026-08-10:**

`run-durable` on 2026-08-10 (guard path, no side effects): deal
`9ca1f339-617f-4e08-946b-7bb00a475fa9` (Tannin Road) → fetched deal + company,
returned `skipped: folder-already-exists` with the live folder id. The Drive
`folder` action inputs (`drive`, `folder`, `title`) are field-verified against
the live connection; watch the first live run after cutover.

## Cutover

**Complete as of 2026-08-10.** The Notion Deals sender was repointed to the
`webhook_url` above and the classic Zap **"Create Google Drive Folder from
Notion"** was disabled — confirmed by Dennis. Not machine-verifiable: classic
Zap and Notion automation config are exposed by neither the SDK CLI nor the
MCP connector.

## Maintainer notes

- Connections: `notion_wf` = work.flowers Notion
  (`02b73654-15c8-85c3-b16a-07304d2beb17`), `gdrive_wf` =
  `02eb8724-3fc7-8edc-9b30-be83af0b327f` (dennis@work.flowers), `logo_dev` =
  `0275391e-224b-8f76-a809-f38843d3bf2e` — an *API by Zapier* connection
  holding the Logo.dev **secret** key (`sk_…`) as `Authorization: Bearer`,
  domain-filtered to `api.logo.dev`. The publishable key that
  [`notion-review-to-company-logo`](../notion-review-to-company-logo/) embeds
  only works on `img.logo.dev` and cannot read brand profiles.
- Fixed Drive targets are constants in [workflow.ts](workflow.ts): shared
  drive `0AHY_MJFjT0WtUk9PVA`, parent folder
  `109hgE0VmTpTFTGUXreEYCNf8xu-jSnc2`.
