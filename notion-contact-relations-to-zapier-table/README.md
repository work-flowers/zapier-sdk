# notion-contact-relations-to-zapier-table

Mirrors each Notion **Contact**'s `Related Company` and `Deals` relations into the Zapier Table **[Mirror] Contact Relations** (`01M9YK5J7ARTN1HHXAKAKQAWJ0`), one row per contact, so [`email-db-updates`](../email-db-updates/) can look up what an email should inherit from its contacts for free instead of reading each contact from Notion (1 task each).

> **Retired 2026-12-16.** [`email-db-updates`](../email-db-updates/), the only reader of the mirror, was retired the same day (CRM linking moved to the `linkEmail` tool of the [`email-link-tools`](https://github.com/work-flowers/notion-workers/tree/main/workers/email-link-tools) Notion Worker). Both deployments are disabled, the [Mirror] Contact Relations Table was deleted, and `zap.json` carries a `retired` note so the publisher never republishes this Zap. The code is kept for reference.

## Trigger

Two deployments of the same `workflow.ts`, both native Notion triggers on the Contacts data source (`21991b07-11ac-81a6-a894-000be4a09a67`) through the work.flowers connection:

| Deployment | Trigger | Why |
| --- | --- | --- |
| `poll-updated` | *Updated Properties in Data Source Item*, watching `Related Company` (`hESV`) and `Deals` (`acT%3A`) | every later change |
| `poll-new` | *New Data Source Item* | a contact created with a company or deal already set fires no update |

Despite the names, both are instant (Notion webhooks, runs ~20-45s after the edit).

**Edits from the other side are covered.** Verified 2026-12-16 with a throwaway probe Zap: adding a contact to a Company's `Contacts` relation, and removing it again, each fired `poll-updated` for that contact about 20s later, with `changed_properties` naming `Related Company`. A deal linked from the Deals side should behave the same, since `Deals` is also a two-way relation, but that side was not tested separately.

## What it does

1. Skips an empty ping (it has no catch hook, but the guard is free).
2. Reads the contact's relations from the trigger item, where a relation arrives flattened to an array of dashed page ids. An item without both relations, or in an unexpected shape, falls back to one Notion read (1 task) rather than blanking the row.
3. Upserts the row, keyed on `Contact Page ID` (dashed): `Company Page IDs` and `Deal Page IDs` hold sorted, comma-separated dashed ids, and `Notion Last Edited` the contact's `last_edited_time`.
   - A **new-item** event never overwrites an existing row: creation is the oldest state a contact has.
   - An **updated-properties** event writes whenever the relations differ. Notion's `last_edited_time` can't order events here: an edit from the Company or Deal side does not move the contact's `last_edited_time` (seen 2026-12-16), so two such edits carry the same old stamp. `Notion Last Edited` is therefore for reference only. Two edits to one contact delivered out of order within seconds would leave the earlier state in the row until the next edit; accepted, because checking would cost a Notion read every run.
   - Rows created by two racing runs are collapsed to the earliest record.

```mermaid
flowchart TD
    A["Notion Contacts trigger:<br/>new contact, or Related Company /<br/>Deals changed (either side)"] --> B{"Empty ping?"}
    B -- yes --> S(["Skip"])
    B -- no --> C{"Item has both relations<br/>in a known shape?"}
    C -- no --> F["Read the contact<br/>from Notion (1 task)"]
    C -- yes --> D
    F --> D{"Row for this contact<br/>in the mirror Table?"}
    D -- no --> E["Create row (free),<br/>dedupe racing creates"]
    D -- yes --> G{"New-item event?"}
    G -- yes --> H(["Leave the row"])
    G -- no --> I{"Relations differ?"}
    I -- no --> J(["Unchanged"])
    I -- yes --> K(["Update row (free)"])
```

## Not covered

- **Trashed contacts keep their row.** No trigger fires on trash, and [`notion-page-deleted-to-zapier-tables`](../notion-page-deleted-to-zapier-tables/) skips Contacts. A stale row is harmless: `email-db-updates` only looks up contacts linked to a live email.
- **No bulk backfill.** The Contacts database had 1,312 contacts on 2026-12-16. Rather than copying them all, `email-db-updates` reads a contact with no row once and writes its row (lazy backfill), and every edit from now on writes one here.

## Task cost

0 tasks per run on the main path: the trigger is free and Zapier Table reads and writes are free. 1 task only when the trigger item can't be used and the contact is read from Notion. Runs per month: one per new contact plus one per relation edit, probably under 200; cost stays ~0.

## Test

`npm install && npm run build && npm test` runs offline assertions (no Zapier calls) over the relation parsing, the ordering rule and the full run body against an in-memory Table.
