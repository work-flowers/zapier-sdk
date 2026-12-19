# zapier-partner-lead-status-to-notion

Keeps the Notion **Partner Leads** database in step with Zapier's **Solution Partner Operations Tool** (SPOT). Each SPOT record gets one row: every **referral lead** on the account (clients we registered with Zapier), and every **project request** Zapier has sent us. Each row has its current status, reason, expiry, converted date, commission rate and Y1/Y2 payout windows, and is linked to the Company, Account Owner contact and Deal where those can be resolved.

The directory name predates the 2026-11-24 restructure, when lead tracking moved off **Companies** properties into its own database so that a company can have more than one lead. The name was kept so the deployed workflow and its history stay continuous.

**Status (2026-11-24):** rewritten in PR #323 and published the same day (`status-trigger` re-pinned to `@1.5.3`; `daily-sweep` created, workflow `01a20cf1-4f69-7f23-9c7b-5dec40831032`). Partner Leads database `42291b07-11ac-8142-af6a-000bf3227cd9` created on the CRM page. Backfill started by `run-durable` on the same source before merge (see [Backfill](#backfill)).

**2026-12-19:** project requests got their own trigger (`request-trigger`) and the sweep went from daily to weekly, at Dennis's request. The sweep had been the only path writing project requests here, at 2–4 tasks a day (~70 a month), while it had caught no referral-lead change the status trigger missed since 2026-12-02. Siblings: [`register-zapier-partner-lead`](../register-zapier-partner-lead/) (the Register Lead button, now on Partner Leads rows), [`spot-project-request-to-notion`](../spot-project-request-to-notion/) and [`spot-accepted-sweep-to-notion`](../spot-accepted-sweep-to-notion/) (which file an accepted project request's Contact, Company and Deal).

## Three deployments, one source

| Deployment | Trigger | Payload | What it does |
| --- | --- | --- | --- |
| `status-trigger` | SPOT `referral_lead_status_change` (polling, `App227952CLIAPI@1.5.3`) | one referral lead | Upserts that lead's row. Fired for real on 2026-12-06 and 2026-12-11. |
| `request-trigger` | SPOT `updated_project_request` (polling, `App227952CLIAPI@1.5.2`, the same trigger as [`spot-project-request-to-notion`](../spot-project-request-to-notion/)) | one project request | Waits 5 minutes (free), so the intake Zap can file an accepted request's Deal, Contact and Company, then upserts that request's row. New 2026-12-19. |
| `weekly-sweep` | Schedule by Zapier, Mondays at 08:00 SGT (daily until 2026-12-19) | nothing | Reads **every** referral lead and project request (one SPOT task each) and upserts whatever changed. The safety net for a missed trigger run; its first runs did the backfill. |

All three run the same `syncRecord` code path and share a free Zapier Table cache, so they are safe to run side by side: whichever handles a change first records it, and the others find nothing to do. A payload with a `lead_id` is a referral-lead event, one with a `project_request_id` is a request event, and anything else is a sweep, which is idempotent, so an extra run only costs its two SPOT reads.

**Why a deployment here and not a step in `spot-project-request-to-notion`:** both run on the same free trigger, and this keeps every Partner Leads write in one place (`syncRecord`, its cache and duplicate guard) instead of copying it into the intake Zap. The cost is a race: an Accepted request's links come from the *SPOT Project Requests* Table, which the intake Zap writes. The 5-minute wait covers the usual case. If the Table still has no row, the request is written without links and its cache row gets no `Modified On`, so its next sync (its next stage event, or the weekly sweep) sees a change and writes the links rather than skipping it.

```mermaid
flowchart TD
    T["SPOT: referral lead status change"] --> E["one referral lead"]
    Q["SPOT: project request stage change"] --> W5["wait 5 min (free)<br/>for the intake Zap to file it"] --> ER["one project request"]
    S["⏰ Mondays 08:00"] --> L["SPOT: read all referral leads<br/>+ find_project_request (all)"]
    L --> R["each record"]
    E --> R
    ER --> R
    R --> C{"cache: same Status +<br/>Modified On?"}
    C -- yes --> U(["unchanged — free"])
    C -- no --> F{"row exists?<br/>(cache, else query by<br/>SPOT Id / Zapier Client Id)"}
    F -- yes --> P["PATCH SPOT-owned fields"]
    F -- no --> K["resolve links:<br/>lead Table → Company · email Table → Account Owner<br/>(else +1 query: Company by Zapier Client Id,<br/>else +1 read: contact's Related Company)"]
    K --> N["create row<br/>(default template if any)"]
    P --> W["write cache row<br/>(no Modified On if Accepted but not filed yet)"]
    N --> W
```

## What gets written

The fields SPOT owns are written on every sync: `Lead Name`, `Type`, `Program`, `SPOT Id`, `Status`, `Status Reason`, `Zapier Client Id`, `Lead Email`, `Source` (project requests), `Submitted On`, `Status Changed On`, `Expires`, `Converted On`, `Commission %`, `Payout Year 1/2`, and `Owner` (partner contact → Notion user through the User IDs Table). **Only fields the record carries are written, and nothing is ever cleared.** SPOT sends a different subset per status: an expiry only on Approved and Expired, and the payout windows only on Converted.

The relations are written differently depending on the record type:

- **Referral lead:** `Company` and `Account Owner` are set **only when the row is created**. After that the row belongs to whoever curates it. Company comes from the register Zap's lead Table, then from the legacy `Zapier Client Id` on Companies (queried only at that point, one task), then from the Account Owner's single `Related Company`. When a lead Table row exists, `Source` is set to `Notion CRM` (the lead was registered from Notion).
- **Project request:** `Deal`, `Company` and `Account Owner` come from the *SPOT Project Requests* Table that the intake Zaps write. They are rewritten on every sync, because they only appear once a request is Accepted and filed. A request that was never filed is linked only to the requester's contact, if one exists.

An unknown status or source is never written, because writing an unrecognised select option creates a new one. It is logged instead.

## Cost

| Path | Tasks |
| --- | --- |
| Either trigger fires, nothing changed | 0 (the trigger, the wait and Table reads are free) |
| A record changed, row exists | 1 (PATCH) |
| A new record | 2–4 (duplicate-guard query, create; for a referral lead the register Zap's Table doesn't know, a Companies query by client id, then a contact read if that finds nothing and the owner is in the CRM) |
| Weekly sweep, nothing changed | 2 (the two SPOT reads) |

That works out to about 9 tasks a month for the sweep (about 60 when it was daily), plus one or two per real status change, wherever it is caught. Project requests change a few times a month: an accepted one is created at Pending and updated at Accepted and again when it is Secured, Lost or expires. The 263 referral leads are mostly event sign-ups that expired in October, so real changes are rare. Each sweep is capped at `MAX_WRITES_PER_RUN = 60` writes. Records over the cap are reported as `deferred` and picked up by the next run.

## Backfill

The first sweep has about 276 records to create (263 referral leads and 13 project requests as at 2026-11-24). With the 60-write cap that takes 5 runs. These were run by hand with `run-durable` on this exact source before the PR merged, because durables are not billed in tasks until 2026-12-01. To repeat it, run the same command until the output shows `deferred: 0`:

```bash
npx zapier-sdk-experimental run-durable "$(jq -n --rawfile w zapier-partner-lead-status-to-notion/workflow.ts '{"workflow.ts": $w}')" --input '{}' --dependencies '{"zod":"4.4.3","@zapier/zapier-sdk":"0.91.0"}' --zapier-durable-version 0.10.1 --connections '{"notion_wf":{"connectionId":"02b73654-15c8-85c3-b16a-07304d2beb17"},"spot":{"connectionId":"02a5085e-1d27-853d-89b7-115a57fc4d32"}}'
```

This replaces `scripts/backfill-zapier-partner-leads.mjs`, which was deleted along with the adoption policy it mirrored. That policy only adopted an untracked lead at `Converted`, so event leads wouldn't put Zapier fields on most of the company list. With leads in their own database there is nothing to pollute: every lead gets a row, and the default **Active** view hides `Expired`.

## The status trigger, and why the sweep exists

`referral_lead_status_change` was pinned to SPOT `@1.5.0`. On 2026-11-24 it reported `status: active` with no error but had **zero runs**, although SPOT showed status changes from September on. Seven of the nine companies then tracked in Notion were stale: Tannin Road was "Approved" but Converted, Maintain It was "Submitted" but Rejected, and three companies were "Approved" but had expired on 9 Nov. The most likely cause is the dedupe-on-a-stable-id defect Zapier fixed for project requests in `@1.5.2` (ticket `9NPEKP-739EJ`), so the trigger is re-pinned to `@1.5.3`.

**Verified 2026-12-19:** it fired on 2026-12-06 and 2026-12-11 and caught every referral-lead change; the sweep wrote no referral-lead row after 2026-12-02. The original caveat follows. SPOT can't be made to change a lead's status on demand, so the test is the next real expiry or conversion: check `list-workflow-runs` on the `status-trigger` deployment. If it never fires, the sweep keeps Notion correct within a day. In that case, raise it with Zapier.

## Tables

| Table | Use |
| --- | --- |
| `01M86D6X6RPBV57GGHXYKTQ9P8` *Partner Leads (SPOT sync)* | **Owned here.** SPOT Id → Page ID, plus last-synced Status and Modified On. This is the change detector. |
| `01KPZFHX4RP6SER3AEK4YJ62BF` *Register Zapier Lead Table* | Client id → Company page id, written by the register Zap |
| `01JYEPSEARXB2Z6BJRCMFGXBC2` | email → Contact page id (`contact-emails-to-zapier-table`) |
| `01KYV1R8BWAZ697HQ8P1QV80AF` *SPOT Project Requests* | request id → Deal/Contact/Company (`spot-project-request-to-notion`) |
| `01JM3J9SG5X6S8GBSSC8AS28AT` *User IDs* | partner contact id ↔ Notion user id |

## Maintainer notes

- **Raw Notion API, not `NotionCLIAPI`.** `create_database_item` and `update_database_item` address properties through a cached schema that lags new properties. The raw API names them directly. Creates pass `template: {type: "default"}` and retry without it **only** on the "no default template" 400 (`isNoDefaultTemplateError`), so a default template added to Partner Leads later is picked up with no code change (repo rule 5).
- **Why the sweep has no further cuts (2026-12-10).** Until then every sweep also queried Companies for all legacy `Zapier Client Id`s up front, a task a day used only when a new lead's row was created; that query now runs only then. The two SPOT reads are the sweep itself: SPOT is the source, so no Table mirror can stand in for them, and the change detection after them is already free (the *Partner Leads (SPOT sync)* Table). Dennis declined weekly on 2026-12-10, while the sweep was the only path for project requests; on 2026-12-19, once `request-trigger` took that over, it went weekly. Dropping it entirely is the remaining option, at the risk of a missed trigger run going unnoticed.
- **The duplicate guard throws** if two rows already match one SPOT id or client id. Two rows for one lead is a data problem a person should see. Picking one, or creating a third, would hide it.
- **The cache is written last**, and a failed cache write is logged rather than retried: the Notion row is already right, and the next sync finds it through the duplicate guard.
- **Step ids carry the SPOT id**, so they live in `syncRecord(ctx, …)`. The publish-time analyzer rejects template-literal step ids in the workflow body but doesn't follow `ctx` into a helper, and it requires every step name in the body to be unique, which is why the event path's partner-contacts step is named `event-partner-contacts`.
- **`@zapier/zapier-durable` stays pinned to 0.10.1.** A publish on a release under a day old failed with `Dependency installation failed`, because the runtime's pnpm enforces a minimum release age.
- **The Companies lead fields were deleted on 2026-11-24** at Dennis's request, the same day as cutover: `Zapier Lead Status`, `Zapier Lead Status Reason`, `Zapier Lead Expires`, `Zapier Lead Converted On`, `Zapier Commission %`, `Zapier Payout Year 1/2`, `Referral Lead Id`, the `Zapier Account Owner` relation and its three `Account Owner …` rollups. `Partner Lead Status` (a rollup) and `Partner Leads` (a relation) replace them on Companies and Deals. **Kept on purpose:** `Zapier Client Id` and `Account Owner Email Override`, because `spot-project-request-to-notion` and `spot-accepted-sweep-to-notion` write both on company create, and this Zap reads `Zapier Client Id` to link older leads.
