# deal-to-client-drive-folder

A Notion deal moves past *Lead* → create the client's Google Drive folder (named
after the company) under **Client Docs** in the Work.Flowers HQ shared drive,
write the folder id back to the Company, then save the client's **brand kit**
from [Logo.dev](https://logo.dev) into a `Brand Kit` sub-folder.

Migration of the classic Zap **"Create Google Drive Folder from Notion"**.
Supersedes the never-deployed
[`deal-won-set-up-client-workspace`](../deal-won-set-up-client-workspace/).

Three deployments of one `workflow.ts` (ids in [`zap.json`](zap.json)):

| Deployment | Trigger |
| --- | --- |
| `poll-updated` | Native Notion: Updated Properties in Data Source Item on Deals, watching **Status** and **Company** (instant) |
| `poll-new` | Native Notion: New Data Source Item on Deals (instant) — a deal created with those properties already set fires only this one |
| `catch-hook` (`019feb0a-9bff-7eed-9854-1759e13c9921`) | Webhooks by Zapier catch hook `https://hooks.zapier.com/hooks/catch/20495893/CpCVkwCvMa719a7BM/`: the original deployment, kept for hand replays (`{"pageId": "…"}`) |

## Workflow

```mermaid
flowchart TD
    A["Native Notion trigger (Status / Company changed, new deal)<br/>or catch hook"] --> B{"Empty ping?"}
    B -- yes --> S1(["Skip — log only"])
    B -- no --> C{"Trigger carries the deal's Status, Company<br/>and Company rollups?"}
    C -- yes --> D{"Status Engaged … Closed Won?"}
    C -- "no (bare id / hand-made POST)" --> C2["Fetch deal page"]
    C2 --> D
    D -- "no (Lead, Closed Lost, Declined)" --> S2(["Skip — free"])
    D -- yes --> D2{"Company set?"}
    D2 -- no --> S2
    D2 -- yes --> F{"Google Drive Folder rollup set,<br/>or folder id in [Table] Company IDs?"}
    F -- yes --> S3(["Skip — folder exists (free)"])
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

**Since 2026-12-15 a folder is made only once a deal is past Lead**: Status
*Engaged*, *Proposal*, *Negotiation*, *In signing* or *Closed Won*. *Lead*,
*Closed Lost* and *Declined* skip before any paid call. Before that, almost
every Zapier Partner Directory lead got a folder and a brand kit at *Lead*
(about 7 of the 9 runs from 2026-10-13 to 2026-12-03), at ~10 tasks each.

Two native Notion triggers on Deals drive it: Updated Properties watching
Status and Company, and New Data Source Item (a page created with a watched
property already set fires only the latter). Both are instant and free. Their
item is the deal page with **flattened** properties, so `Status` is a string,
`Company` an array of page ids, and the Deals rollups over the Company
(`Company Name`, `Domain` = the Company's Website, `Google Drive Folder` = its
folder-URL formula) arrays of values. Everything the Zap needs is on the item,
so **neither the deal nor the company page is read**.

The duplicate-folder guard is free too: the `Google Drive Folder` rollup off
the trigger, then [Table] Company IDs (`Notion Page ID` → `Google Drive Folder
ID`, mirrored from the Company by
[`notion-companies-to-zapier-table`](../notion-companies-to-zapier-table/)),
which covers an item taken just before another run's write-back landed.

Until 2026-12-15 a Notion **Deals database automation** (`…cb5b0b80`) POSTed
here through one of its two webhook actions; the other feeds
[`deal-to-client-slack-channel`](../deal-to-client-slack-channel/), which
stays on it. **Remove the Drive folder webhook action from that automation**
once the native deployments are live, and keep the Slack one. Until then the
catch hook still reads an automation payload as delivered (REST-shaped
rollups, same Status gate), so the overlap creates no second folder, though
the two could race on the very first event. `snapshotOfPage` needs every
property it reads to be present and readable; anything else (a bare page id
for a hand replay, a hand-made POST) reads the deal page once rather than read
"missing" as "empty".

## Cost

About **4–6 trigger events a month** from Status and Company edits, of which
only deals reaching *Engaged* or later for the first time cost anything.

| Path | Paid calls | Tasks |
| --- | --- | --- |
| Empty ping, Lead / Closed Lost / Declined, no Company | none | 0 |
| Folder already exists (rollup or Table) | none (Tables are free) | 0 |
| Folder created, no brand kit | Drive folder, Notion PATCH, (logo.dev lookup) | 2–3 |
| Folder created with brand kit | the above, + 1 more lookup after a first crawl, Brand Kit folder, logo, brandmark, up to 3 banners, guide Doc | 6–11 |
| Hand replay (`{pageId}`) | + 1 deal-page read | +1 |

Before 2026-12-15 each event re-read the Company (1 task), and every *Lead*
deal got the full folder + brand kit: about 55 tasks a month.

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

- **The idempotence guard reads the deal's `Google Drive Folder` rollup, then
  [Table] Company IDs** (since 2026-12-15; until then it read the Company
  page). The Table is a mirror of the Company's `Google Drive Folder ID` (fed
  by [`notion-companies-to-zapier-table`](../notion-companies-to-zapier-table/))
  and is only read; the find-or-create table row is gone and the mirror
  materialises it.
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

**Native trigger, 2026-12-15** — `snapshotFromTrigger` run offline against
the eight deal payloads of 2026-11-16..2026-12-15 (automation shape) and
native items modelled on deal-won-to-newsletter-subscriber's live Deals items
of 2026-12-10..13: Status, Company, Company Name, Domain and the folder rollup
read correctly in both shapes, a filled folder rollup reads as "exists", and an
item missing `Domain` or a payload missing `Status` falls back to the deal
read. Not yet exercised live.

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
