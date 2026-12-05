# notion-comment-to-slack-thread

> **✅ Re-enabled 2026-11-12** (disabled 2026-10-31 to 2026-11-12). It was turned off, with its companions, because Next Gen Zap billing (from 2026-12-01) was going to charge at least 1 task per run, and the two event-driven Zaps ran ~1,100 times a month each, nearly all skips. On 2026-11-12 Zapier dropped the planned 1-task floor (per a Zapier PM in the NoCodeOps Discord, not yet on the pricing page): a run that exits without running an app action is free. Those skips exit at plain code and Zapier Table reads, so they will cost nothing. The revival also added a **Reject** button to the Slack link prompt.

Notion → Slack half of the **Slack thread ↔ Notion discussion two-way sync** (TKT-825). A new comment in a linked task discussion posts into the linked Slack thread as a bot message under `<author> (via Notion)`.

Companions: [`slack-thread-to-notion-discussion`](../slack-thread-to-notion-discussion/) (reverse direction) and [`slack-notion-thread-sync-sweep`](../slack-notion-thread-sync-sweep/) (resolve detection + backstop).

## Trigger

`NotionCLIAPI@2.39.2` / `new_comment`, **deliberately unscoped** (no `datasource_id`/`database_id`/`page_id`) — it sees every comment on every page shared with the integration, and the Slack→Notion side links *any* pasted Notion page, so a scope would silently drop replies on pages outside it. It was scoped to the Tasks data source until 2026-09-29, when a reply on a Projects page (SEO Remediation) never reached Slack. Verified with a throwaway private probe 2026-09-29: the unscoped deployed trigger fired ~60s after a comment on a Projects page. Verified deployed 2026-09-01: fires ~4 seconds after a comment is created and delivers the **full comment object** (`id`, `discussion_id`, `rich_text`, `created_by`, `display_name`), so no fetch-back call is needed. **Do not re-add a scope.** (The 2026-09-01 note that an unscoped poll returned nothing was a sample poll, not the deployed trigger.) Comments on unlinked discussions exit at the free `thread_map` lookup, so the broader trigger costs no tasks. This replaced the original catch-hook + Notion-webhook design entirely (no webhook subscription, verification token, or HMAC anywhere).

```mermaid
flowchart TD
    T[Notion comment created on a Tasks page] --> E{created_by == hardcoded integration bot id?}
    E -- yes --> S1[skip - own comment, echo layer 1]
    E -- no --> L{thread_map has discussion_id?}
    L -- no --> S2[skip - unlinked discussion]
    L -- "yes, resolved/deleted" --> S3[skip - thread closed]
    L -- "yes, active" --> D{comment_id in message_map?}
    D -- yes --> S4[skip - already mirrored]
    D -- no --> A[resolve author name + avatar:\nInternal User IDs table, Slack users.info,\nNotion users API fallback]
    A --> P[post Slack thread reply as_bot\nusername 'author via Notion'\nicon = author's Slack avatar]
    P --> W[write message_map row origin=notion]
```

## Behaviour notes

- **Author resolution** uses the **Internal User IDs** Table first (`Notion User ID` → First/Last name **and** `Slack User ID`), falling back to `GET /v1/users/{id}` (its `name`, or the person's email when the name is blank, which Notion API 2026-12-01 returns as `null`), then to "Notion user".
- **The bot icon is the author's own Slack profile picture** — `users.info` (`profile.image_192`) via `sdk.fetch` on the Slack connection, keyed off the Table's `Slack User ID` (`f3`). Verified live 2026-09-02 that the Slack connection's token accepts `users.info` through `sdk.fetch`. Falls back to the author's Notion `avatar_url` when there is no Slack mapping, and to the Zapier default icon when neither exists. (The reverse direction cannot do this: Notion's `display_name` on comments takes a custom *name* only — the API has no avatar field.)
- Posting `as_bot` is load-bearing: the companion Zap's `user.is_bot` guard is what stops this post from echoing back into Notion.
- The `message_map` row is written right after the post returns (the Slack `ts` isn't known before); the `is_bot` guard covers the seconds-wide gap.
- Comment `rich_text` is flattened to plain text v1; mentions render as names, block-level formatting is dropped.
- **Notion's nested replies don't sync back as nesting (2026-11-12).** A reply typed in the Notion UI under a specific comment is still one comment in the linked discussion, so it posts to Slack like any other. In the other direction, the API can't nest, so mirrored Slack messages appear as top-level items. See [`slack-thread-to-notion-discussion`](../slack-thread-to-notion-discussion/README.md#notion-now-nests-replies-and-the-api-cant-2026-11-12).

## Task cost

- **Runs:** ~1,100 a month (the trigger is unscoped, so it fires on every comment the integration can see; nearly all are unlinked-discussion skips).
- **Skip paths: 0 tasks.** Own-comment is plain code; unlinked, closed-thread and already-mirrored are Zapier Table reads (free).
- **Main path: usually 2 tasks** (Slack `users.info` avatar `sdk.fetch` + the Slack post). 1 when the author has no Slack mapping; 3 if the author isn't in the Internal User IDs Table and so needs `GET /v1/users/{id}` as well. The `message_map` write is a Table write, free.
- **Until 2026-12-05 every run, skips included, cost 1 task more:** echo layer 1 read the bot's own id from `GET /v1/users/me` (an `sdk.fetch`) before any guard. The id is now hardcoded as `NOTION_BOT_USER_ID` (`142d872b-594c-81a3-971a-00274ec71b63`, the value that call returned on 2026-12-05). If the `notion_wf` connection is ever swapped for a different integration, update the constant; until then echo layer 2 (`message_map`) still stops the sync's own comments mirroring back.

## Data

| Store | ID |
| --- | --- |
| `thread_map` Table | `01M1DXXXH3E7K7JWDJYA1R50CF` |
| `message_map` Table | `01M1DXY3QEF60HX7HW8XYVE5AF` |
| Internal User IDs Table | `01JM3J9SG5X6S8GBSSC8AS28AT` |

Design + spike evidence: [Notion task TKT-825](https://app.notion.com/p/3ce91b0711ac811aa266cfae9b977315).
