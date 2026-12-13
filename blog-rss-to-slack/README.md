# blog-rss-to-slack

Durable that announces new work.flowers blog posts in Slack **#marketing**
(`C08GV0YNBK9`), posting as **BlogBot** (`:blogger:` icon, unfurl on):
`New <link|blog post> published`.

Replaces the classic Zap **"Share new Blog Posts in Slack"**.

- **Workflow ID:** `019fffd7-a3e5-733a-b85b-57bea38537c0` · account-visible · enabled
- **Trigger:** RSS by Zapier `new_feed` polling
  `https://www.work.flowers/blog/index.xml` (smart trigger style, default interval)
- **Editor:** https://zapier.com/durables-editor/019fffd7-a3e5-733a-b85b-57bea38537c0

```mermaid
flowchart TD
    A[RSS: new item in\nblog/index.xml] --> B{Link contains\n/blog/tags or\n/blog/authors?}
    B -->|yes| Skip[skip: tag-or-author-page]
    B -->|no| C[post-to-marketing\nSlack #marketing as BlogBot]
```

## Cost

**Runs:** one per new blog post, about 2 a month (BigQuery `run_task_estimate`, 2026-11-12
to 2026-12-12: 2 runs, 2 tasks).

| Path | Tasks |
|---|---|
| Skip: tag or author page | 0 |
| New post: Slack message to #marketing | 1 |

The RSS polling trigger is free, so this is 1 task per post.

## Behaviour notes

- The blog feed emits an entry when a new **tag** or **author** index page appears;
  those are filtered out exactly as the classic Zap did (substring match on
  `https://www.work.flowers/blog/tags` / `…/blog/authors`).
- A payload with content but no `link` throws loudly — that is a feed shape we failed
  to understand, not a non-event.
- Polling triggers never backfill: entries published while the workflow is disabled
  are not announced when it is re-enabled.

## Cutover

Done 2026-08-14: published disabled (running both Zaps would have double-posted every
new entry), then the classic Zap "Share new Blog Posts in Slack" was turned off and
this durable enabled the same day (classic-off confirmed by Dennis, not
machine-verifiable). Polling has no backfill, so anything published inside that brief
gap goes unannounced.

## Tested

- 2026-08-14 `run-durable`: tag-page payload skips (`tag-or-author-page`); real-post
  payload builds the exact classic message text (verified via `previewOnly`, no Slack
  post sent); empty-ping guard in place.
