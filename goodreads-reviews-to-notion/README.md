# goodreads-reviews-to-notion

Migrated from the classic two-step Zap **"Log Book Reviews in Notion"**. The directory keeps its original name; the trigger moved from Goodreads to Readwise Books on 2026-11-23.

When Dennis marks a book **Finished** in **Readwise Books**, this durable creates a **"Book Review"** idea in the work.flowers Notion **Social Content** data source — a finished book becomes a LinkedIn content idea.

## Trigger

- **Readwise (Unofficial) — "Book Finished"** (`App233252CLIAPI@2.0.0` / `book_finished`), work.flowers' private CLI integration. Source: [work-flowers/zapier-readwise](https://github.com/work-flowers/zapier-readwise).
- A polling trigger (Readwise Books has no webhooks) on `GET readwise.io/books/api/v1/books`, at the durable default (~1/min). That's one request per poll against Readwise's 20/min limit for that endpoint, and polls cost no tasks.
- **Dedupes on `<book id>-finished`**, so each finished book fires exactly once — no dedup ledger is needed. A re-read moved back to Finished does not fire again.
- Ignores books whose shelf change is dated more than 30 days back, so a book logged late with an old finish date won't fire.
- Replaced RSS by Zapier "New Item in Feed" on the Goodreads read-shelf feed (`RSSCLIAPI@1.1.0` / `new_feed`).

## What it writes

A Social Content page:

| Property | Value |
| --- | --- |
| Name (title) | `Book Review: <title> by <author>` (the `by <author>` clause is dropped if the book has no author) |
| Type (select) | `Book Review` |
| Channel (multi-select) | `LI@dchiuten` |
| Author (people) | Dennis |

Page creation uses `template_mode: "default"` (repo rule 5); the Social Content data source has no default template today, so the create falls back to no-template.

## Cost

**Runs:** one per book marked Finished, about 7 a month (BigQuery `run_task_estimate`,
2026-11-12 to 2026-12-12: 7 runs, 14 tasks; the trigger moved to Readwise Books on
2026-11-23, so the monthly figure is uncertain).

| Path | Tasks |
|---|---|
| Skip: empty ping | 0 |
| Finished book: create the Social Content page with its default template | 2 |

The ~1/min polling of Readwise costs no tasks.

## Flow

```mermaid
flowchart TD
  A[Readwise Books: Book Finished] --> B{Book title or link?}
  B -- no, empty/test tick --> S1[skip: empty-payload]
  B -- no, but has content --> ERR[throw: unrecognized payload]
  B -- yes --> C[Create Social Content 'Book Review' page]
```

## Maintenance notes

- **No dedup ledger by design** — the trigger delivers each finished book once. Default posture otherwise: idempotent-ish write, accept the rare duplicate a whole-run replay could produce (acceptable for a low-volume personal feed).
- **Unrecognized-payload posture: throw** (repo default). A payload with real content but no extractable book title or link is treated as a trigger schema change and raises. An empty/test tick skips silently.
- **The trigger connection** is Dennis's Readwise (Unofficial) connection (`trigger.authentication_id`), holding his Readwise access token.
