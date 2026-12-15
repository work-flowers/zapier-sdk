# product-changelogs-rss

One page per changelog entry per product in the Notion database **Product
Changelogs** (data source `6d311e8f-6533-4dbe-8c86-6c7581b58942`), each with
its product's logo.dev logo as the page icon. Replaced the
`api-changelog-sync` and `lovable-changelog-sync` Notion Workers (deleted
2026-11-06).

**Moved here on 2026-12-05** from `work-flowers/notion-workers`
(`scripts/changelog-zap/` and `scripts/changelog-backfill.ts`), where its copy
had been hand-published and drifted from what was deployed. The original Zap
(`01a1aea0-1d78-7532-84b4-7418bfce4c87`) was created **private**, which can't
be changed, so this directory recreated it account-visible (repo rule 7) as
`01a24503-4b90-7b63-a7bf-3cb75faeb13d`, live 2026-12-05. The old one was
deleted the same day; see `replaces` in [`zap.json`](zap.json).

| File | What it is |
| :-- | :-- |
| [`workflow.ts`](workflow.ts) | The durable. |
| [`backfill.ts`](backfill.ts) | Local, re-runnable fill of every past date of the **Mintlify** feeds from their `.md` pages; skips Keys that already exist. `--icons` sets the logo icon on existing pages. Not published: the publisher uploads only `workflow.ts`. |

```mermaid
flowchart TD
  T["RSS by Zapier: New Items in Multiple Feeds<br/>(5 feeds, smart polling)"] --> F{"feed_url in FEEDS?"}
  M["Manual run<br/>{ backfill_feed_url }"] --> R["Read the whole feed"] --> L["For each item"] --> K
  F -- no --> S["skip"]
  F -- yes --> K{"body kind"}
  K -- mintlify --> MD["Slice that date's section<br/>from the page's .md twin"]
  K -- md --> PM["The item page's .md twin,<br/>below its title"]
  K -- page --> WP["Web Parser by Zapier<br/>(markdown)"]
  PM --> C
  MD --> C["cleanBody + escape for<br/>Markdown v2"]
  WP --> C
  C --> Q["Query Product Changelogs by Key"]
  Q -- found --> U["Replace page body;<br/>set icon if missing"]
  Q -- none --> IC{"logo domain in<br/>ICON_UPLOADS?"}
  IC -- yes --> N["Create page<br/>(Name, Product, Entry Date, URL, Key)"]
  IC -- no --> I["logo.dev brand logo -> Notion file upload"] --> N
```

## Feeds

| Product | Feed | Body from | Key |
| :-- | :-- | :-- | :-- |
| Notion API | `developers.notion.com/page/changelog/rss.xml` | `mintlify`: that date's section of the `.md` page | `notion-api:<ISO date>` |
| Lovable | `docs.lovable.dev/changelog/rss.xml` | `mintlify` | `lovable:<ISO date>` |
| Notion | `www.notion.com/releases/rss.xml` | `page`: the release page via Zapier's Web Parser (markdown) | `notion:releases/<date>` |
| Claude | `claude.com/resources/articles/rss.xml` (the Claude blog; `claude.com/blog/rss.xml` serves the same feed) | `page`, no `strip` patterns yet | `claude:resources/articles/<slug>` |
| Zapier Platform | `docs.zapier.com/integrations/news.xml` (Zapier Developer Platform News: Platform CLI, core and schema releases, one page per release) | `md`: the release page's `.md` twin | `zapier-platform:integrations/news/<year>/<version>` |

For each item the workflow builds the body (per the feed's `body.kind`), looks
the page up by `Key`, and either creates it (with the logo icon) or replaces
its body (and sets the icon if the page has none). It throws, rather than
writing an empty page, when the content can't be found.

- **`mintlify`** feeds have one RSS item per date and no usable body, so the
  text is sliced from the site's own `.md` page: cleaner than any scraper.
- **`md`** feeds have one RSS item per page on a Mintlify site, so the body
  is that page's own `.md` twin, from below its `# ` title (the agent front
  matter and "Documentation Index" note above it are dropped).
- **`page`** is the generic default for any other feed: one RSS item per page,
  body from Web Parser, with the lead image put first, relative links made
  absolute, and lines matching the feed's `strip` patterns dropped.

The Notion lookup is the de-dupe: writes upsert on `Key`, and a query that
returns more than one page for a Key throws (`Duplicate pages for …`) rather
than guessing. Two runs for the same new item at the same moment can still
both create, per the repo's idempotency posture; trash the extra by hand.

## Adding a feed

1. Add a `Product` select option in Notion.
   If the logo domain is new, the first page uploads its logo and logs the
   file upload id; add that id to `ICON_UPLOADS` in `workflow.ts` so later
   pages reuse it for free.
2. Add an entry to `FEEDS` in `workflow.ts` (`mintlify` if it's a Mintlify
   changelog page with one item per date, `md` if each item is its own
   Mintlify page, else `page`; plus the logo domain) and its URL
   to `trigger.params.urls` in `zap.json`, then merge (merging republishes).
3. Backfill it: a `page` or `md` feed by running the workflow once with
   `{ "backfill_feed_url": "<feed url>" }`; a `mintlify` feed with
   `npx tsx product-changelogs-rss/backfill.ts <feed id>` after adding it to
   that script's `FEEDS` too, since its RSS only carries the last 15 dates.
   The script calls Notion directly with the `notion-worker-automations`
   token (see its header).

## Cost

Polls are free. Per new item (main path): 1 body fetch (the `.md` page for
**mintlify** and **md**, one Web Parser action for **page**) + 1 Key query + 1 page
create = **3 tasks**. An update to an existing page is the same 3 (fetch,
query, replace), plus 1 if the page has no icon. An unknown `feed_url` skips
before any call: free.

**Icons are free since 2026-12-11.** Each logo is uploaded to Notion once, and
the file upload id is kept in `ICON_UPLOADS` (one per logo domain: `notion.com`,
`lovable.dev`, `claude.com`, `zapier.com`). Notion lets an attached file upload be attached
again to any number of pages, and it never expires once attached, so new pages
reuse it. Before, every new page paid 4 calls for its icon (logo.dev lookup,
logo download, upload create, upload send), so a new page was 7 tasks. A domain
missing from `ICON_UPLOADS` still uploads (those 4 tasks) and logs the id to
add. If Notion ever rejects a stored id, the create is retried without the icon
(the failed call is free), so the entry is still written, just without its
logo.

Volume, from run history Dec 5-11 2026: 9 runs in about 6 days (8 creates, 1
update), so roughly 40 new pages a month: about **120 tasks a month**, down from
about 280. A full backfill of a feed costs about 3 tasks per item; the Claude
blog feed holds its 47 most recent articles (~140 tasks), and `backfill_limit`
takes only the newest N.

**Zapier Platform** (added 2026-12-15) releases about once or twice a month
(10 items in the feed, May to Dec 2026), so it adds roughly **5 tasks a
month**. Its newest 3 releases were backfilled on 2026-12-15 (22 tasks, since
each backfilled page uploaded the logo before its id was stored); the 7 older
items were left out.
The **Zapier SDK** changelog (`docs.zapier.com/sdk/changelog`) has no feed:
`rss.xml` and `.xml` paths there 404, its source is a private GitLab repo, and
npm publishes none (checked 2026-12-15). It shipped about 25 versions a month
lately, so it would cost about 75 tasks a month if it ever gets one.

## Gotchas found building it (2026-11-06)

- **Mintlify changed its `.md` output** in late October 2026, from raw MDX
  (`<Update label="…">` blocks) to rendered markdown with a bold `**Date**`
  line per entry. That is what broke both workers: their parsers found zero
  entries and every run failed.
- **Mintlify's RSS feeds carry only the last 15 dates**, and Notion API's has
  no body, hence the backfill script and the `.md` slicing.
- **Publishing doesn't replay existing feed items**: no runs fired when the
  trigger went live, so every new feed needs an explicit backfill.
- **The durable sandbox has no DNS.** Global `fetch` fails with `EAI_AGAIN`;
  use `sdk.fetch(url, { method: "GET" })`, which goes out through Zapier's
  Relay.
- **The Notion app's "API Request" action drops a JSON string body.** A query
  with a `Key` filter came back unfiltered (100 arbitrary rows), and a PATCH
  failed with `body.type should be defined`. The workflow calls Notion through
  `sdk.fetch` with the connection instead, and refuses to overwrite a page
  whose `Key` doesn't match exactly.
- **No `Date` in workflow code** (the durable runtime's determinism guard), so
  `pubDate` is parsed by regex.
- The Zapier Notion connection only sees pages shared with the **Zapier**
  integration; the database had to be shared with it by hand.
- **Icons:** the workflow can't use an `img.logo.dev?token=pk_…` URL: the
  publish analyzer rejects *any* key in source (`hardcoded-credential`), even
  logo.dev's publishable one. It instead calls the logo.dev Brand API through
  the `logo_dev` connection, downloads the logo as a 256px PNG, uploads it to
  Notion and sets it as a `file_upload` icon. A brand logo.dev doesn't know
  (yet) just leaves the page without an icon. Pages backfilled before that
  carry the equivalent external `img.logo.dev` icon, set by
  `backfill.ts --icons` with the publishable key.
- **Web Parser drops headings** on Notion's release pages, so their bodies
  read as plain paragraphs (the hero image and links survive).

## Notion API version

Calls Notion at `Notion-Version: 2026-12-01` (bumped 2026-12-05 from
2026-03-11, first published by this directory's first publish). On that
version page bodies are Notion-flavored Markdown v2, so `cleanBody` escapes
`<` and `$` outside code (`escapeMarkdownV2Literals`, also copied into
`backfill.ts`) to keep them literal as v1 did. The query sends
`filter_properties=Key`, since only `Key` is read.
