# deal-to-client-slack-channel

Deal webhook from Notion → create the client's Slack channel with an
AI-shortened `deal-*` name, write the channel id back to the Company, and
invite the deal owner (unless it's Dennis, whose Slack connection created the
channel and is therefore already in it).

Migration of the classic Zap **"Create Client Slack Channel from Notion"**.

- **Workflow ID:** `019feb0a-51c3-729c-9e8f-759eed70a2b2` (account-visible)
- **Trigger:** Webhooks by Zapier catch hook —
  `https://hooks.zapier.com/hooks/catch/20495893/C1a22fqjigbJS2n2t/`
  (this is the URL the Notion automation POSTs to; the workflow-level
  `trigger_url` is Zapier-internal)
- **Editor:** <https://zapier.com/durables-editor/019feb0a-51c3-729c-9e8f-759eed70a2b2>

## Workflow

```mermaid
flowchart TD
    A["Notion Deals automation / button<br/>POSTs deal page to catch hook"] --> B{"Empty ping?"}
    B -- yes --> S1(["Skip — log only"])
    B -- no --> C{"Payload carries the deal page<br/>(Deal Name, Company, Owner)?"}
    C -- yes --> D{"Company relation set?"}
    C -- "no (bare id)" --> C2["Fetch deal page (1 task)"]
    C2 --> D
    D -- no --> S2(["Skip"])
    D -- yes --> E["Fetch company page"]
    E --> F{"Slack Channel ID<br/>already set?"}
    F -- yes --> S3(["Skip — channel exists"])
    F -- no --> G["AI by Zapier (standard/auto):<br/>shorten name to deal-* slug"]
    G --> H["normalizeChannelName —<br/>deterministically re-enforce the rules"]
    H --> I["Slack: create channel"]
    I --> J["PATCH company:<br/>Slack Channel ID = channel id"]
    J --> K{"Deal owner set<br/>and not Dennis?"}
    K -- no --> S4(["Done — no invite"])
    K -- yes --> L["[Table] Internal User IDs:<br/>Notion user id → Slack user id<br/>(miss THROWS: config gap)"]
    L --> M["Slack: invite owner to channel"]
```

## Expected cost

About 5 runs a month (11 live runs from 2026-10-13 to 2026-12-08, all from
the Deals automation, which fires when a deal's Company is set). Tasks per run:

| Path | Tasks |
| --- | --- |
| Empty ping, deal has no company, archived deal | 0 |
| Company already has a channel | 1 (company read) |
| Channel created, owner is Dennis | 4 (company read, AI, create channel, write-back) |
| Channel created, owner invited | 5 (+ invite; the Table lookup is free) |
| Payload is a bare page id (button, replay) | +1 (deal read) |

**Since 2026-12-10 the deal is read from the payload, not re-fetched.** The
Deals automation sends the whole page in `data`, and none of the three
properties used (`Deal Name`, `Company`, `Owner`) has property-level
permissions, so they always arrive. `dealFromPayload` falls back to the paid
read when any of them is missing, the page id doesn't match, or the `Company`
relation is truncated (`has_more`). The snapshot is seconds old; the guard
that decides whether to create a channel, the company's `Slack Channel ID`,
is still read live from the company page (that field *is* permission-restricted,
so the automation's `Slack Channel` rollup can't be trusted for it). The same
automation (two webhook actions) also feeds
[`deal-to-client-drive-folder`](../deal-to-client-drive-folder/), so it stays
on either way; that is why this Zap was not moved to a native Notion trigger.

## What changed vs the classic Zap

- **The idempotence guard reads the Notion page, not [Table] Company IDs.**
  The Table copy is fed *from* the `Slack Channel ID` property by
  [`notion-companies-to-zapier-table`](../notion-companies-to-zapier-table/),
  so the page is the fresher store and is already in hand. The classic Zap's
  find-or-create table row is no longer needed — the mirror materialises it.
- **No write to the long-gone `Slack Channel` url property.** It is now a
  formula on Companies that renders the URL from `Slack Channel ID`.
- **The AI's output is deterministically normalized** (`normalizeChannelName`):
  lowercase, hyphens only, forced `deal-` prefix, hard 20-char cap — so a
  sloppy completion can't produce an invalid channel name.
- **A missing owner→Slack mapping throws** instead of failing silently, since
  it means a teammate is missing from [Table] Internal User IDs.
- Empty-ping skip per repo convention (the classic Zap simply had no guard and
  errored on catch-URL tests).

## AI step (repo rule 6)

Prompt lives in
[`deal-to-client-slack-channel-prompt.md`](deal-to-client-slack-channel-prompt.md);
`node scripts/check-prompts.mjs` keeps it in sync with the embedded literal.
Tier is `standard/auto` (1x task): naming a channel is a trivial generation
task and every naming rule is re-enforced in code afterwards.

Verified cases (offline `run-action` harness, 2026-08-10):

| Company Name | Standard output | Valid |
| --- | --- | --- |
| Tannin Road Pty Ltd | `deal-tannin` | ✅ |
| Metropolitan YMCA Singapore | `deal-ymca` | ✅ |

## Testing

`dealFromPayload` was checked on 2026-12-10 against the payloads of all nine
live automation runs since 2026-10-13: each parsed to the same deal name,
company and owner a page read gives, and a bare `{data:{id}}` falls back to
the read.

`run-durable` on 2026-08-10 (guard path, no side effects): deal
`9ca1f339-617f-4e08-946b-7bb00a475fa9` (Tannin Road) → fetched deal + company,
returned `skipped: channel-already-exists` with the live channel id. The
create/invite path is exercised offline by the AI harness above plus
field-verified `new_channel` / `channels_invite_v2` inputs; watch the first
live run after cutover.

## Cutover

**Complete as of 2026-08-10.** The Notion Deals sender was repointed to the
`webhook_url` above and the classic Zap **"Create Client Slack Channel from
Notion"** was disabled — confirmed by Dennis. Not machine-verifiable: classic
Zap and Notion automation config are exposed by neither the SDK CLI nor the
MCP connector.

## Incident note: bot owner on a deal (ZAP-72)

On 2026-11-17, the upstream deal automation assigned the deal owner to the
record creator. For this deal, the creator was the Zapier bot user
`142d872b-594c-81a3-971a-00274ec71b63`, not a human. The workflow correctly
reported that this bot user had no entry in `[Table] Internal User IDs`; the
run created the Slack channel before reaching that validation, so the channel
needed manual reconciliation.

Dennis disabled the automation that copied the creator into the deal owner
field. No workflow code change is required for this incident. If a similar
error appears, first verify that the deal owner is a human and that the owner
has a matching Notion-user-to-Slack-user mapping before replaying the run.

## Maintainer notes

- Connections: `notion_wf` = work.flowers Notion
  (`02b73654-15c8-85c3-b16a-07304d2beb17` — **never** the Knoxx connection),
  `slack_wf` = `020cae54-a27c-86d6-93a9-27b012c17e74`.
- Dennis's Notion user id is pinned in the source
  (`DENNIS_NOTION_USER_ID`) — the classic Zap held it in a Zapier component
  variable. It matches [Table] Internal User IDs / dennis@work.flowers.
- Slack rejects a duplicate channel name with `name_taken`; that's loud on
  purpose, because the guard said no channel exists for the company.
