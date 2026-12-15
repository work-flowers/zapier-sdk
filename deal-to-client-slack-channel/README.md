# deal-to-client-slack-channel

Deal in Notion moves past Lead → create the client's Slack channel with an
AI-shortened `deal-*` name, write the channel id back to the Company, and
invite the deal owner (unless it's Dennis, whose Slack connection created the
channel and is therefore already in it).

Migration of the classic Zap **"Create Client Slack Channel from Notion"**.

Three deployments of the same `workflow.ts` (see `zap.json` `deployments[]`):

- **poll-updated** (since 2026-12-15): native Notion *Updated Properties in
  Data Source Item* on Deals, watching **Status** and **Company**. Instant
  (Notion webhook) and free.
- **poll-new** (since 2026-12-15): native Notion *New Data Source Item* on
  Deals, because a deal created with Status/Company already set fires only
  this one.
- **catch-hook** (`019feb0a-51c3-729c-9e8f-759eed70a2b2`, account-visible):
  `https://hooks.zapier.com/hooks/catch/20495893/C1a22fqjigbJS2n2t/`. The
  Deals database automation that POSTed here was deleted on 2026-12-15. Kept
  for the Deals *Create Slack Channel* button and hand replays (`{"pageId":
  "…"}`); same Status gate.

A channel is created only once the deal is **Engaged, Proposal, Negotiation,
In signing or Closed Won**, the same gate as
[`deal-to-client-drive-folder`](../deal-to-client-drive-folder/). Lead,
Closed Lost and Declined skip before any paid call.

## Workflow

```mermaid
flowchart TD
    A["Native Deals trigger (Status/Company changed, new deal)<br/>or catch hook (button, replay)"] --> B{"Empty ping?"}
    B -- yes --> S1(["Skip — log only"])
    B -- no --> C{"Trigger carries the deal and its<br/>Company Name / Slack Channel rollups?"}
    C -- yes --> D
    C -- "no (bare id, webhook)" --> C2["Fetch deal page (1 task)"]
    C2 --> D{"Status Engaged..Closed Won?"}
    D -- no --> S2(["Skip — free"])
    D -- yes --> E{"Company set?"}
    E -- no --> S3(["Skip"])
    E -- yes --> F{"Slack Channel rollup set, or<br/>[Table] Company IDs has a channel id?"}
    F -- yes --> S4(["Skip — channel exists (free)"])
    F -- no --> K{"Owner set, human,<br/>not Dennis?"}
    K -- yes --> L["[Table] Internal User IDs:<br/>Notion user → Slack user<br/>(miss THROWS before anything is created)"]
    K -- no --> G
    L --> G["AI by Zapier (standard/auto):<br/>shorten name to deal-* slug"]
    G --> H["normalizeChannelName"]
    H --> I["Slack: create channel"]
    I --> J["PATCH company:<br/>Slack Channel ID = channel id"]
    J --> M{"Owner to invite?"}
    M -- yes --> N["Slack: invite owner"]
    M -- no --> Z(["Done"])
    N --> Z
```

## Expected cost

Runs: every Status or Company change on any deal, plus every new deal. Most
end at the Status gate or the channel-exists guard, both free. Channels are
actually created a few times a month at most (11 automation runs from
2026-10-13 to 2026-12-08, most of them for companies that already had one).

| Path | Tasks |
| --- | --- |
| Empty ping, archived deal, status not eligible, no company, channel exists | 0 |
| Channel created, owner is Dennis / a bot / unset | 3 (AI, create channel, write-back) |
| Channel created, owner invited | 4 (+ invite; the Table lookups are free) |
| Catch-hook payload (button, replay) | +1 (deal read) |

**Since 2026-12-15 nothing is read from Notion on the trigger paths.** Before
that every run read the company page (1 task) for the channel guard, because
the automation's webhook leaves out the permission-restricted `Slack Channel
ID`, so its `Slack Channel` rollup arrived missing. Native trigger items do
include it, so the deal's `Slack Channel` and `Company Name` rollups replace
the company read. `snapshotOfPage` returns null (and the deal is read once)
whenever a property it needs is missing or in a shape it can't read, so a
missing rollup is never taken as "no channel". The second guard,
[Table] Company IDs, is free and covers two runs seconds apart (a Status and a
Company edit), where the second run's rollup snapshot predates the first
run's write-back. As before, concurrent runs racing past both guards are
possible but rare; Slack's `name_taken` then fails the second loudly.

## What changed vs the classic Zap

- **The idempotence guard is the deal's `Slack Channel` rollup, then
  [Table] Company IDs** (since 2026-12-15; before that the company page).
  The Table copy is fed *from* the `Slack Channel ID` property by
  [`notion-companies-to-zapier-table`](../notion-companies-to-zapier-table/).
  The classic Zap's find-or-create table row is no longer needed.
- **No write to the long-gone `Slack Channel` url property.** It is now a
  formula on Companies that renders the URL from `Slack Channel ID`.
- **The AI's output is deterministically normalized** (`normalizeChannelName`):
  lowercase, hyphens only, forced `deal-` prefix, hard 20-char cap — so a
  sloppy completion can't produce an invalid channel name.
- **A missing owner→Slack mapping throws** instead of failing silently, since
  it means a teammate is missing from [Table] Internal User IDs. Since
  2026-12-15 the lookup runs before the channel is created, so nothing needs
  reconciling by hand, and a bot owner is skipped rather than looked up.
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

`snapshotFromTrigger` checked on 2026-12-15 against a real native Deals item
(from `deal-won-to-newsletter-subscriber`'s run of 2026-12-13: flattened
Status, Company ids, Owner user objects, `Company Name` and `Slack Channel`
rollups) and a REST-shaped automation payload: the native item parses with no
read, and a webhook without the `Slack Channel` rollup falls back to the read.

`run-durable` on 2026-08-10 (guard path, no side effects): deal
`9ca1f339-617f-4e08-946b-7bb00a475fa9` (Tannin Road) returned
`skipped: channel-already-exists`. Watch the first live create after the
2026-12-15 change.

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
field. Since 2026-12-15 the owner lookup runs before the channel is created,
and a bot owner is skipped, so this case no longer leaves a channel behind. If a similar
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
