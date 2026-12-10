# sow-signed-to-deal-won

When a Client agreement in **Agreement Pipeline** reaches **Signed** in Notion, mark its related Deal
**Closed Won**.

**Status:** enabled on Zapier. Since the TKT-1092 cutover (2026-12-04) Agreement Pipeline is the only
source: the legacy SOWs data source was removed (the last SOW, CarTimes, closed its Deal through it on
2026-12-04). The Agreement Pipeline automation and the classic Zap's shutdown are tracked under
[Cutover](#cutover).

Migration of the classic Zap **"SOW Signed -> Mark Deal as Won"**. The last hop
of the deal lifecycle these Zaps drive:
[`esignatures-status-to-notion`](../esignatures-status-to-notion/) sets the Deal
to *In signing* when the agreement goes out and advances the row's own status, and — once a
human, that Zap or the Agreement File Analyzer lands the row on **Signed** — this one closes the Deal.

## What it does

1. Runs when a row's `Status` changes in Agreement Pipeline (native Notion trigger, see [Trigger](#trigger)).
   Skips an empty payload (`{skipped: "empty-payload"}`), which can only come from a manual run now.
2. Reads the gate straight off the trigger item, for free: the parent data source, `Status`,
   `Counterparty type` and the `Deals` relation. The item's properties are flattened (status and select
   as their option name, relations as arrays of page ids). Only if the item lacks those properties or has
   an unfamiliar shape (for example a manual run with just `{"data":{"id":…}}`) does it read the page
   from Notion instead (1 task).
3. Requires the parent to be Agreement Pipeline `42491b07-11ac-8198…`, `Status` = Signed and
   `Counterparty type` = Client. The pipeline holds every kind of agreement, so the Counterparty type gate
   keeps consultant, vendor and corporate agreements away from Deals.
4. Skips if the page is archived/trashed, belongs to any other data source, fails the gate, or has no
   Deal relation (normal — not every agreement hangs off a deal; parity with the classic Zap's "Related
   Deal Exists" filter).
5. Sets the Deal's `Status` to **Closed Won**. One agreement, one deal: the first
   id is written, any extras are only reported in the run output (matching
   `esignatures-status-to-notion`, which moves the first Deal to In signing).

```mermaid
flowchart TD
    A["Native Notion trigger<br/>(Agreement Pipeline, Status changed)"] --> B{"Empty payload?"}
    B -- yes --> S(["Skip"])
    B -- no --> I{"Trigger item carries<br/>Status, Counterparty type, Deals?"}
    I -- yes --> D{"Archived?"}
    I -- no --> C["Read the page (1 task)"]
    C --> D
    D -- yes --> S
    D -- no --> SRC{"Parent data source?"}
    SRC -- "other" --> S
    SRC -- "Agreement Pipeline" --> G{"Status = Signed<br/>and Counterparty type = Client?"}
    G -- no --> S
    G -- yes --> H{"Deal linked?"}
    H -- no --> S
    H -- yes --> E["Set the Deal's Status<br/>to 'Closed Won'"]
    E --> F(["Return page/deal ids + source"])
```

## Trigger

Native Notion polling trigger **Updated Properties in Data Source Item**
(`NotionCLIAPI@2.41.1` / `updated_data_source_item_properties`) on Agreement Pipeline, through the
work.flowers connection, watching only `Status` (property id `ND%5Di`). The trigger is free, and every
Status change fires a run; the ones that aren't a signed client agreement skip before any paid call.

Until 2026-12-10 the Zap was fed by a Notion DB automation on Agreement Pipeline
(`42d91b07-11ac-8168-94e1-004de6150306`, Status → Signed) posting to the catch hook
`https://hooks.zapier.com/hooks/catch/20495893/8DfHFErXShjCLRNn/`, and before 2026-12-04 by a matching
automation on the retired SOWs data source. The automation's payload made every run read the page (1 task),
including the consultant and corporate agreements it was never going to act on. Swapping the trigger
retires that catch URL.

## Cutover

1. ⏳ **Turn off the Agreement Pipeline automation** `42d91b07-11ac-8168-94e1-004de6150306`
   (Status → Signed, webhook to the old catch URL) in the Notion UI once the native-trigger version is
   published. After the publish its posts go nowhere. Its last post here was 2026-12-10 02:30Z.
2. ✅ (retired 2026-12-04 with the SOWs database) The Notion SOWs automation
   (`32891b07-11ac-80a2-82c6-004def8c7cb8`) posted here; confirmed 2026-11-02 when the Sakana AI SOW
   closed DEAL-85.
3. ⏳ Turn the classic Zap **"SOW Signed -> Mark Deal as Won"** off in the Zapier UI. Not
   verifiable from the CLI.

## Connections

| Alias | App key | Connection | Connection id |
|---|---|---|---|
| `notion_wf` | `NotionCLIAPI` | `work.flowers \| Dennis` | `02b73654-15c8-85c3-b16a-07304d2beb17` |

## Cost

Every Status change on Agreement Pipeline is a run. Between 2026-12-04 and 2026-12-10 the old automation
posted 2 signed rows (a director resolution and a consulting agreement, neither for a Client). Each
agreement moves through a few statuses, so expect a few dozen runs a month, nearly all free skips.

| Path | Tasks |
| --- | --- |
| Skip on the trigger item (not Signed, not Client, no Deal, archived) | 0 |
| Deal closed | 1 (the `update_database_item` write) |
| Item unusable, page read instead | +1 |

So one task per won deal, which is the whole monthly cost (estimated at under 10). Before the switch every signed row cost a read and a won
deal cost 2.

## Maintainer notes

- **Runtime:** SDK 0.130.3 / durable 0.18.3 (monthly bump). TKT-1089 moved it to 0.115.1 / 0.14.1 (from 0.99.0 / 0.12.5; Zapier refuses
  publishes below SDK 0.107.0).
- The Deal status write is idempotent — re-marking a won deal is a no-op, so a
  duplicate delivery or a manual re-fire is safe.
- Verified live 2026-08-14 via `run-durable`: main path against the Terrascope
  SOW (deal already Closed Won, so the write changed nothing), no-deal skip
  (SCW Amendment), and the empty-ping skip.
- **2026-12-10:** moved from the catch hook to the native Notion trigger and stopped re-reading the page.
  The trigger item is taken as current: it is read within a minute or two of the change, and the Deal write
  is idempotent, so a stale item can at worst close a Deal whose agreement was un-signed in that window.
- Verified 2026-11-27 for TKT-1089 via `run-durable` on SDK 0.115.1 / durable 0.14.1, no writes:
  a Draft pipeline row → `not-signed` (the page's parent resolved to Agreement Pipeline), a Tasks
  page → `not-an-agreement`, an empty ping → `empty-payload`. Closing a Deal from a pipeline row is
  left to the TKT-1089 end-to-end test: closing a Deal fires the Deals automations
  (newsletter subscriber, Xero contact, Drive folder, Slack channel), so it isn't run on a real Deal.

## Test

To check it live, flip a test Client row in Agreement Pipeline (with a Deal already Closed Won, so the
write is a no-op) to Signed, and look for the run within a couple of minutes. With `run-durable`, pass a
trigger item:

```bash
SOURCE_FILES="$(jq -n --rawfile workflow workflow.ts '{"workflow.ts": $workflow}')"
zapier-sdk --experimental run-durable "$SOURCE_FILES" \
  --dependencies '{"@zapier/zapier-sdk":"0.130.3","zod":"4.6.7"}' \
  --zapier-durable-version '0.18.3' \
  --connections '{"notion_wf":{"connectionId":"02b73654-15c8-85c3-b16a-07304d2beb17"}}' \
  --input '{"object":"page","id":"<pipeline-page-id>","parent":{"data_source_id":"42491b07-11ac-8198-b685-000bf23f6e17"},"properties":{"Status":"Signed","Counterparty type":"Client","Deals":["<deal-id>"]}}' \
  --private
```

`--input '{"data":{"id":"<pipeline-page-id>"}}'` exercises the page-read fallback instead.
