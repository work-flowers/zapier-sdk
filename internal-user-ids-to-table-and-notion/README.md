# Internal User IDs → Zapier Table + Notion People

Keeps the internal cross-system identity map in sync. One person, keyed on their
work email, gets a row in the **"User IDs" Zapier Table**
(`01JM3J9SG5X6S8GBSSC8AS28AT`) and — new in this durable — the same IDs mirrored
onto their row in Notion's native **People** data source
(`a0791b07-11ac-8364-9113-07ea21165718`).

Durable port of five classic Zaps, one per source system. All five were
`trigger → Table find-or-create → filter → Table update`; the Notion mirror is
added functionality. Three **table-only** deployments (Lovable, Supercut and
Cal.com, 2026-12-21) record an app's user id on the Table and nothing else, so
[`gws-suspended-user-offboarding`](../gws-suspended-user-offboarding/) can tell
for certain which apps a departing person had.

| Deployed workflow | Trigger | Writes | Status |
|---|---|---|---|
| `internal-user-ids-slack` | `SlackCLIAPI@1.39.2` · `team_join` | Slack User ID | ✅ Live |
| `internal-user-ids-harvest` | `HarvestCLIAPI@1.0.14` · `new_user` | Harvest User ID | ✅ Live |
| `internal-user-ids-linear` | `WebHookCLIAPI@1.1.1` · `hook_v2` (Linear posts its own webhook) | Linear User ID | ⏸️ Retired 2026-12-10 (no longer use Linear); not republished since 2026-12-21 |
| `internal-user-ids-notion` | `App233228CLIAPI@1.0.1` · `new_user` | Notion User ID | ✅ Live |
| `internal-user-ids-zapier` | `ZapierManagerCLIAPI@1.8.2` · `team_member` (team `20491667`) | Zapier ID | ✅ Live |
| `internal-user-ids-lovable` | `App235435CLIAPI@2.2.4` · `poll` (API by Zapier, `GET /v1/workspaces/{id}/members`, every minute) | Lovable User ID (Table only) | 🆕 Created on merge |
| `internal-user-ids-supercut` | `App235435CLIAPI@2.2.4` · `poll` (API by Zapier, `GET /v1/workspace/members`, every minute) | Supercut User ID (Table only) | 🆕 Created on merge |
| `internal-user-ids-calcom` | `App235435CLIAPI@2.2.4` · `poll` (API by Zapier, `GET /v2/teams/469322/memberships`, every minute) | Cal.com User ID (Table only) | 🆕 Created on merge |

> ⏸️ **Retired 2026-12-10:** work.flowers no longer uses Linear, so the Linear
> deployment is disabled and nothing below needs doing. Kept for reference.
>
> ⚠️ **The Linear deployment has its own catch-hook and receives nothing until
> Linear is repointed at it.** Set **Linear → Settings → API → Webhooks** to:
>
> ```
> https://hooks.zapier.com/hooks/catch/20495893/CDYh6npEuajLK2eTK/
> ```
>
> Subscribe it to the **User** resource. Until then the classic "Add New Linear
> User ID" Zap still owns the Linear feed, so **leave that one enabled**.
>
> Two traps when looking this URL up again:
> - It is **not** at the top level of `get-workflow` — it lives at
>   `triggers[0].details.webhook_url`.
> - The `trigger_url` field is the durable's *internal* endpoint and rejects
>   unauthenticated POSTs (`Expected valid JWT in authorization header`). It is
>   not the webhook target.
>
> ```bash
> npx zapier-sdk-experimental get-workflow <workflow_id> --json \
>   | python3 -c "import json,sys;print(json.load(sys.stdin)['data']['triggers'][0]['details']['webhook_url'])"
> ```

## Files

One shared core, five thin entry files. Each deployment publishes exactly two
source files: its own entry renamed to `workflow.ts`, plus `sync.ts` verbatim.

| File | Role |
|---|---|
| `sync.ts` | All logic. Exports `runUserIdSync(ctx, source, rawInput)`; each entry file wraps it in `defineDurable` with a literal name, which the publish-time analyzer requires. |
| `workflow.<source>.ts` | Five-line entry; published as `workflow.ts`. |

## Table-only sources

For apps with a member-list API but no Zapier trigger, a deployment polls that
list with API by Zapier's free **New Item From API** trigger (dedupe on the
member's id) and sets `tableOnly` in `SOURCES`. Such a run:

- writes the id onto the person's **existing** Table row, matched on email, and
  stops. It never creates a row: these lists can hold clients and personal
  accounts, and every team member already has a row from
  [`gws-new-user-provisioning`](../gws-new-user-provisioning/).
- on an email miss, tries the row's **Email Aliases** column (`f19`,
  comma-separated, kept by hand). Dennis and Nasri sign up to Cal.com as
  `dchiuten@` and `nasri.nasir@`, because their primary addresses belong to
  Notion's own Cal.com workspace for Setup Session bookings.
- failing that, checks whether the id is already on some row (a replayed poll
  item) and does nothing if so. Otherwise a member outside `work.flowers` is a
  logged skip, and one **on** `work.flowers` **throws**: a team member under an
  address the Table doesn't know, whose unrecorded id would hide the app from
  their offboarding checklist. Fix it by adding the address to their row's
  Email Aliases.
- never touches Notion, so every path is 0 tasks.
- sees only joins. Polling never replays existing members, so a new source needs
  a one-off backfill of the current members when it is added. Removals aren't
  seen either, which offboarding doesn't need.

| Source | Endpoint | Skips | Backfill |
|---|---|---|---|
| Lovable | `GET https://api.lovable.dev/v1/workspaces/eVu7HCS8xJgBYNihlzY5/members` (Business plan, `workspaces:read` key) | `role: external_collaborator` | 2026-12-21: Dennis, Peter, Nasri (all members) |
| Supercut | `GET https://api.supercut.ai/v1/workspace/members` | none | 2026-12-21: Dennis, Nasri (all members) |
| Cal.com | `GET https://api.cal.com/v2/teams/469322/memberships` (workFlowers team) | `accepted: false` (the dedupe key includes `accepted`, so acceptance fires again) | 2026-12-21: Dennis, Peter, Nasri (all members; Dennis and Nasri by hand, since their Cal.com emails are aliases) |

Response filters keep only the fields the code reads, so bios and Cal.com's
Stripe metadata never reach Zapier's run history.

To add one: an `App235435CLIAPI` connection with the app's key, a Table column,
a `SOURCES` entry with `tableOnly: true`, an entry file, a `pending-create`
deployment in `zap.json`, and the backfill.

**Why not one self-detecting `workflow.ts`?** The durable `ctx` exposes no
workflow identity and the trigger payload arrives unwrapped, so the only runtime
discriminator would be payload shape — and Harvest's `new_user` and Zapier
Manager's `team_member` are both `{ id, email }`. Guessing wrong writes a Harvest
ID into the Zapier column, so each deployment states its source explicitly.

Entries import `./sync.ts` **with the extension** — the runner is Node ESM and
an extensionless specifier fails with `ERR_MODULE_NOT_FOUND`.

## What it does

```mermaid
flowchart TD
    T1[Slack team_join] --> X
    T2[Harvest new_user] --> X
    T3[Linear webhook] --> X
    T4[Notion new_user] --> X
    T5[Zapier Manager team_member] --> X
    T6[Lovable / Supercut / Cal.com member polls] --> L
    L[["skip external collaborators and pending invites;<br/>find Table row by Email"]] --> LR{row exists?}
    LR -- yes --> LU([set the app's User ID if it changed;<br/>no Notion])
    LR -- no --> LI{id already on a row?}
    LI -- yes --> NOOP3([nothing to do])
    LI -- no --> LD{work.flowers email?}
    LD -- no --> NOOP2([skip: not a tracked team member])
    LD -- yes --> ERR([throw: alias, map by hand])

    X[["extract { email, userId }<br/>skip bots / non-person / wrong webhook type"]] --> V{valid email<br/>and user id?}
    V -- no --> NOOP([no-op])

    V -- yes --> F[find Table row by Email<br/>free Table read]
    F -- miss --> C[create row<br/>Email + this ID]
    F -- hit --> U[update row if the ID changed]
    C --> R
    U --> R

    R{People page id<br/>cached on the row?}
    R -- yes --> READ
    R -- no --> N{Notion user id known?<br/>from the row, or this payload}
    N -- no --> SKIP([Table updated;<br/>People mirror skipped])
    N -- yes --> Q[query People where<br/>Person contains user id]
    Q -- no match --> SKIP
    Q -- match --> FRESH[["freshly linked →<br/>mirror EVERY ID on the row"]]
    FRESH --> READ

    READ[read People page] --> D{any property<br/>actually differs?}
    D -- no --> CACHE
    D -- yes --> W[update People page]
    W --> CACHE[cache People page id +<br/>Notion user id on the Table row]
```

### The join

Notion's People data source is **Notion-managed**: rows are workspace members
and guests, and the API refuses to create them. So this workflow only ever
*updates* People rows — repo rule 5 (apply the default template on create) has
nothing to apply to.

Matching is `Table.Notion User ID → People.Person`. Notion reserves `Email` as a
read-only built-in on the People collection (`people:email`), so an Email
property **cannot** be added to it — attempting to returns
`Cannot modify read-only property schema for people collection: people:email`.
The `Person` people-property is filterable by user id, which gives an exact
join without one.

The resolved page id is cached on the Table row as `Notion People Page ID`, so
the steady-state path is one free Table read and no Notion query.

### Self-healing backfill

The first time a person's People page is resolved, **every** ID already on their
Table row is pushed across, not just the triggering one. Someone who joined
Slack months before they were invited to Notion gets fully populated the moment
the Notion `new_user` event links them.

A person with no matching People row (contractors, service accounts, anyone not
in the Notion workspace) is a clean no-op on the Notion side — the Table is
still updated, and the link heals on a later run.

### Idempotency

The People page is read before it is written and skipped when nothing differs,
so replays and re-fires cost no Notion write. Every side effect sits in its own
`ctx.step`.

## Cost

**Runs:** a few a month across the five deployments, one per new person in a source system
(BigQuery `run_task_estimate`, 2026-11-12 to 2026-12-12: `slack` 2, `notion` 1, `linear` 2
before it was disabled, `harvest` and `zapier` 0; 0 tasks). **Thin data:** the paid paths
below are from the code.

| Path | Tasks |
|---|---|
| Skip: bot, non-person, wrong webhook type, no email or id | 0 |
| Table find, create or update only (no Notion user id known, or no People match) | 0, or 1 for the People query |
| People page id cached: read the page, nothing differs | 1 |
| …and a property differs: read + update | 2 |
| First link: query People, read, update | 3 |

Table reads and writes are free, so a new hire costs at most about 3 tasks per source
system, ~15 across all five. The three table-only deployments are 0 tasks on every path
(free poll, free Table reads and writes), at about one run per new member of each app.

## Schema

Properties added to the Notion People data source for this workflow:
`Slack User ID`, `Linear User ID`, `Notion User ID` (all `rich_text`).
`Zapier User ID` and `Harvest User ID` already existed but were empty
workspace-wide.

Columns added to the Zapier Table: `Notion People Page ID` (`f15`); `Lovable User ID`
(`f16`), `Supercut User ID` (`f17`) and `Cal.com User ID` (`f18`) on 2026-12-21, for the
table-only sources; `Email Aliases` (`f19`) the same day, read by them.

Column ↔ property mapping — note the one name mismatch:

| Table column | People property |
|---|---|
| `Slack User ID` | `Slack User ID` |
| `Harvest User ID` | `Harvest User ID` |
| `Linear User ID` | `Linear User ID` |
| `Notion User ID` | `Notion User ID` |
| **`Zapier ID`** | **`Zapier User ID`** |

`SimplePay Employee ID`, `Zapier Partner Contact ID`, `First Name`, `Last Name`
and `Active` live on the Table but have no source Zap and are not mirrored.

## Cutover

The durables were published **enabled**, alongside the still-running classic
Zaps. That overlap is safe: both write the same value from the same payload, and
the durable reads before it writes, so the second writer is a no-op. Polling
triggers set a watermark on activation rather than replaying history, so
enabling them did not backfire a queue of old members.

Remaining steps:

1. Repoint Linear's outgoing webhook (see the warning above), then disable the
   classic **Add New Linear User ID**.
2. Disable the other four classic Zaps in the Zapier UI: **Add New Slack User
   ID**, **Add New Harvest User ID**, **Add New Notion User ID**, **Update
   Zapier User ID**.

## Maintainer notes

- **Connection:** `notion_wf` → `02b73654-15c8-85c3-b16a-07304d2beb17`
  (`work.flowers | Dennis`). Never the Knoxx connection — see [CLAUDE.md](../CLAUDE.md).
- **Republish every deployment together** whenever `sync.ts` changes; they share it (the pipeline does this, since `sync.ts` is not an entry file).
- **The Linear deployment has a webhook trigger**, so it has its own catch-hook
  URL. Linear's outgoing webhook must point at it — see `zap.json`.
- The one-time backfill that seeded the join (Table `Notion User ID` /
  `Notion People Page ID`, and the existing IDs onto the 9 matching People rows)
  used the `notion-worker-automations` token from 1Password, because the Notion
  MCP connector refuses the People data source
  (`This object is managed by Notion and isn't accessible via MCP`). The Zapier
  `NotionCLIAPI` connection *can* read and write it, which is what the workflow
  uses at runtime.
