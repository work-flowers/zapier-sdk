# slack-thread-to-notion-discussion

> **⏸️ Retired 2026-12-05.** The Slack ↔ Notion comment sync isn't worth keeping; all three Zaps ([`slack-thread-to-notion-discussion`](../slack-thread-to-notion-discussion/), [`notion-comment-to-slack-thread`](../notion-comment-to-slack-thread/), [`slack-notion-thread-sync-sweep`](../slack-notion-thread-sync-sweep/)) were disabled together. The daily sweep alone cost ~40 Zapier tasks per run. Code and the `thread_map` / `message_map` Tables are kept, so re-enabling all three restores it.

Slack → Notion half of the **Slack thread ↔ Notion discussion two-way sync** (TKT-825, modelled on Linear's Slack integration). Mention a ticket ID (`TKT-###`) or paste a Notion page URL in any public Slack thread and the bot asks in-thread whether to link it (**Approve** and **Reject** buttons, open to anyone in the thread). On approval the thread links to that Notion page: the thread gets a Notion discussion of its own: a page-level one when the page has no open page-level thread, otherwise one on a 💬 callout block appended to the end of the page (see *Why an anchor block* below), the whole thread backfills into it, and from then on every human message in the thread mirrors as a Notion comment under the Slack author's own name (`display_name`, no name-prefix hack).

Companions: [`notion-comment-to-slack-thread`](../notion-comment-to-slack-thread/) (reverse direction) and [`slack-notion-thread-sync-sweep`](../slack-notion-thread-sync-sweep/) (resolve detection + self-healing backstop).

## Trigger

`SlackCLIAPI@1.40.1` / `anywhere_message` ("New Public Message Posted Anywhere") — **public channels only** (v1 scope). Deployed Slack triggers are event subscriptions: delivery in seconds, and thread replies DO fire with `thread_ts` (verified by deployed test 2026-09-01 — sample polls never show replies, which is documented test-time behaviour, not a limitation).

Every public message invokes the durable, but non-matching messages exit at the free guard path (plain code + Zapier Table reads consume no tasks).

```mermaid
flowchart TD
    T[Slack message posted anywhere public] --> B{bot author?}
    B -- yes --> S1[skip - echo layer 1]
    B -- no --> K[key = thread_ts or ts]
    K --> L{thread_map has key?}
    L -- "yes, active" --> D{already in message_map?}
    D -- yes --> S2[skip - already mirrored]
    D -- no --> C[POST Notion comment to discussion_id\nwith display_name 'author via Slack']
    C --> W[write message_map row origin=slack]
    L -- "yes, resolved/deleted" --> S3[skip - thread closed]
    L -- no --> R{text has TKT-### or Notion URL?}
    R -- no --> S4[skip - not opted in]
    R -- yes --> Q[resolve page: unique_id query / URL parse]
    Q -- not found --> N[post warning reply in Slack thread]
    Q -- found --> X{URL-provided page:\naccessible to notion_wf?}
    X -- no --> S5[skip - not a linkable page, no reply]
    X -- yes --> AP[start Request Approval once via createActionRun\ncallbackUrl = durable callback, run parks]
    AP -- "no click, expires after 30 days" --> S6[nothing happens]
    AP -- "callback: run finished" --> RD[read decision: getActionRun,\nelse callback body]
    RD -- Declined --> DC{thread has a row meanwhile?}
    DC -- no --> DW[write thread_map row state=declined\nlater mentions here skip]
    DC -- yes --> S8[leave it]
    RD -- Approved --> RC{thread linked meanwhile?}
    RC -- yes --> S7[skip]
    RC -- no --> OP{page already has an open\npage-level thread?}
    OP -- no --> P[create page-level discussion\nwith Slack permalink header]
    OP -- yes --> AB[append 💬 callout anchor block\nopen discussion on that block]
    P --> M[write thread_map row state=active\nf5 = anchor block id or empty]
    AB --> M
    M --> F[fetch full thread via thread_replies]
    F --> BF[backfill each human message in order\n+ message_map rows]
    BF --> OK[post confirmation reply in thread]
```

## Behaviour notes

- **Opt-in is a mention, then one approval click.** The ticket ID can arrive mid-thread; the backfill covers everything before it. The approval is Slack's `request_approval` action, posted as a thread reply (`approval_type: channel`, `thread_ts`) with a **Reject** button (`decline_inclusion: yes`, since 2026-11-12) and **no approver restriction**. It holds until someone clicks and returns `status: "Approved"` or `"Declined"` with the `responder`; Zapier expires unanswered requests after **30 days**, at which point nothing happens.
- **The approval is started with `createActionRun`, never `runAction`.** `runAction` polls for at most 180s and then throws `ZAPIER_TIMEOUT_ERROR`; inside a `ctx.step` that throw was retried, and **every retry posted another prompt** (2026-10-05, `#deal-alfalah`: four prompts ~4 min apart, and the one approval landed on an attempt that had already timed out, so nothing linked). The 2026-09-29 spike only "blocked" because it was clicked inside those 180s. Now the `start-approval` step posts the prompt once, passing a `ctx.createCallback` URL (31-day deadline) as `callbackUrl`. Zapier POSTs the finished run there, and the parked run wakes and reads the decision with `getActionRun`, falling back to the callback body once the run is past Zapier's 7-day result retention.
- **No pending row, by design.** An ignored request leaves no state, so mentioning a page again (same thread or another) re-prompts. After approval the run re-checks `thread_map` so a slow second approval never opens a duplicate discussion.
- **Reject dismisses the thread for good.** A rejection writes a `thread_map` row with state `declined` (channel, thread, page; no discussion id), so every later message in that thread exits at the free guard, mentions included. A decline never overwrites a row written meanwhile (an approval on another prompt wins). Neither companion reads a non-`active` row. To let a rejected thread be linked after all, delete its `declined` row and mention the page again.
- **Republishing this Zap may orphan waiting approvals.** Zapier's docs say pending runs on a previous version won't run (documented for classic Zaps; untested on durables). Approvals parked on the old `runAction` version (before the callback fix) cannot complete either way: they time out and exhaust their retries. Anyone whose request was pending after a republish just re-mentions the page.
- **Echo suppression** is two-layer: the companion Zap posts to Slack `as_bot`, so `user.is_bot` drops it here (the trigger's `listen_for_bots: no` is set too but has proven inconsistent — the code re-checks); `message_map` dedupe covers replays.
- **A `TKT-###` that doesn't resolve** posts a `:warning:` reply into the thread — visible to the person who typed it, never a silent drop or a red run for a typo.
- **A pasted Notion URL that can't host a discussion** is checked with a `GET /v1/pages/{id}` against `notion_wf` before any discussion is opened, and the thread is just left unlinked — no reply, since (unlike a mistyped `TKT-###`) none of these is a mistake the poster needs to be told about. A **404** means the page is outside the work.flowers workspace. A **400 validation_error ("Provided ID … is a database, not a page")** means the URL points at a database (full-page database links parse identically — hit live 2026-09-28 in `#general` when the NDA-workflow announcement linked the NDAs database, ticket 54); the 400 is deterministic, so retrying cannot succeed, and `pageAccessible` returns false for both cases. The access check also avoids posting into channels the sync bot isn't permitted to post in (e.g. Slack Connect channels the app isn't approved for) — a real failure mode hit in `#proj-notion-setup-sessions-ops` when an earlier version of this guard tried to reply.
- **Backfill caps at 50 messages** (newest kept), logged loudly when hit; the sweep can pick up stragglers.
- **Concurrency**: two first-messages racing the link can in theory both create a discussion (Tables have no atomic create-if-absent). Accepted as rare + cleanup-able per repo posture; everything is keyed on `thread_ts`.
- **The trigger's `text` is unusable for formatting** — Zapier pre-processes it (link `<`/`|`/`>` and emphasis markers stripped, e.g. `…copy_linkproject>`). The Zap reads `raw_text` (Slack's original mrkdwn; also present on `thread_replies`), falling back to `text`, and resolves bare `<@U123>` mentions to handles via Slack `user_by_id` (one task per distinct mention; a failed lookup falls back to the id).
- Slack `raw_text` is converted to Notion markdown for links and entities: `<url|label>` → `[label](url)`, `<url>` → bare URL, `<#C1|chan>`/`<@U1|name>`/`<!here>` keep their label, and `&amp; &lt; &gt;` are decoded (links are parked behind placeholders so the `:emoji:` strip can't mangle URL colons). Emphasis converts too: `*bold*` → `**bold**`, `~strike~` → `~~strike~~`, `•`/`◦` bullets → `- ` lists (`_italic_` and `>` quotes are already valid Markdown; code spans/blocks pass through untouched). Delimiters only convert when they hug non-space text at word edges, so a stray `2 * 3` is left alone. `slack-notion-thread-sync-sweep` carries the same converter for backstop mirrors.
- **Comments are sent as Notion-flavored Markdown v2** (`markdown_version: "v2"`, since 2026-12-05, ahead of the Notion API 2026-12-01 bump where it becomes the default). v2 parses inline tags and dollar-sign math, so after decoding the entities every literal backslash, less-than sign and dollar sign outside code is backslash-escaped: a bold tag typed literally in Slack would otherwise turn bold, and an unknown or malformed tag (a mention tag with bad attributes, say) fails the whole comment with a 400 (`Markdown errors blocked parsing`). The tags are described in words on purpose: written literally, even inside code spans, this paragraph is the only change that lines up with the `zapier-durables-docs` Notion Worker failing to copy this README into Notion from 2026-12-05 (the sync reported `Markdown diff failed during parse_markdown`). Code spans and blocks stay unescaped, since v2 consumes a backslash inside them. All of this was checked live on 2026-12-05, along with line breaks, links, bold/italic/strike and code.
- Slack-side **edits and deletes do not propagate** (no Zapier trigger exists for them); the sweep may reconcile text later (v2).

## Data

| Store | ID |
| --- | --- |
| `thread_map` Table | `01M1DXXXH3E7K7JWDJYA1R50CF` |
| `message_map` Table | `01M1DXY3QEF60HX7HW8XYVE5AF` |
| Tasks data source (`Ticket ID` unique_id) | `27a91b07-11ac-81ed-973f-000ba6da1441` |

Design + spike evidence: [Notion task TKT-825](https://www.notion.so/3ce91b0711ac811aa266cfae9b977315).

## Notion now nests replies, and the API can't (2026-11-12)

Mirrored comments no longer read as one thread in Notion. **The sync still writes what it always has**: the first comment opens a discussion, and every later message is posted into it with `discussion_id`. On the first thread linked after the revival (the *dennis@work.flowers / Arvind* meeting note), the comments API returns all of them with one `discussion_id` and the same parent, including a reply Dennis typed in the Notion UI.

**What changed is Notion's UI.** It now nests a reply under the specific comment it answers, shown indented with a *Hide reply* toggle. This is threaded comments, an early-access Notion feature (not GA or beta). The comments API has no way to reply to a specific comment: `POST /v1/comments` takes a `parent` (page or block) or a `discussion_id`, nothing more. So every mirrored message lands at the top level of the discussion and renders as its own item, in order and under its author's name. Existing threads render the same way, e.g. the October thread on *Obtain Claude Partner Network Certified status*.

- **Not a bug here, and not fixable from the API today.** Revisit if the comments API gains a reply-to-comment field.
- **Side observation:** comments created on 2026-11-12 report `parent: {type: "block_id", block_id: <page id>}` where October's reported `page_id`, on both `2022-06-28` and `2026-03-11`. A UI reply has the same parent, so this is not what changes the nesting. Nothing in the sync reads `parent`.
- **Untested workaround:** open every linked thread on a 💬 callout block (see *Why an anchor block*) and check whether block discussions nest. Editing one ever-growing comment would lose per-author attribution, so it was ruled out.

## Why an anchor block

The Notion API cannot open a second page-level thread. A page-parented comment opens a fresh discussion only when the page has none open; otherwise it joins the **most recently created** open thread (re-verified 2026-10-30). Until 2026-10-30 the link step posted page-parented regardless, and that day it linked a Slack thread to a task's open status-update thread, so every later status update on the task was mirrored into Slack.

So the link step first lists the page's open comments (`GET /v1/comments` returns only unresolved ones). If any is page-parented, it appends a 💬 callout carrying the Slack link and opens the discussion on that block. Verified live 2026-10-30 on a throwaway page: the block comment got its own `discussion_id`, a page-parented comment posted afterwards still joined the page-level thread rather than the block's, and [`notion-comment-to-slack-thread`](../notion-comment-to-slack-thread/)'s unscoped `new_comment` trigger fired on the block comment. The block id lands in `thread_map` f5, which [`slack-notion-thread-sync-sweep`](../slack-notion-thread-sync-sweep/) already queries before the page id.

- **Residual race:** a thread opened on the page between the check and the post is still joined. The window is seconds.
- **Several Slack threads per page** now work: each one past the first gets its own anchor block and discussion.
- When Notion's API can open a second page-level thread, drop the anchor and always post page-parented.
