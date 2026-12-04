# esignatures-status-to-notion

eSignatures fires; we look the contract id up in the mapping Table to find which **Agreement
Pipeline** row it belongs to, and move that row's status on: Status → `Sent for signature` /
`Signed`, `Sent date` / `Signed date` stamped, and on send a Client agreement's Deal moves to
`In signing`. **No PDF is filed here** (see [Agreement Pipeline](#agreement-pipeline)).

**Status:** ✅ Enabled. Replaces the classic **Update SOW / Project Addendum Status When Sent for
Signature** and **Signed SOWs / Project Addenda** Zaps. **Since the TKT-1092 cutover (2026-12-04)
Agreement Pipeline is the only agreement type.** The SOW, Project Addendum and NDA branches, and the
executed-PDF filing only those databases used, were removed with the old databases and send Zaps
([`esignatures-send-for-signing`](../esignatures-send-for-signing/),
[`notion-nda-to-esignatures-draft`](../notion-nda-to-esignatures-draft/)). See
[Legacy branches](#legacy-branches-removed-2026-12-04) for what they did.

**Durable ×2.** One shared [`shared.ts`](shared.ts) deployed twice:

| Deployment | Entry file | Trigger |
| --- | --- | --- |
| `esignatures-contract-sent-to-notion` | [`workflow.sent.ts`](workflow.sent.ts) | `contract_sent_to_signer` |
| `esignatures-contract-signed-to-notion` | [`workflow.signed.ts`](workflow.signed.ts) | `contract_signed` |

**Republish both together** whenever `shared.ts` changes.

Each entry file calls `defineDurable` itself, with a string-literal name, and passes its body to
`runStatusSync` in `shared.ts`. Until 2026-09-28 `shared.ts` exported a `defineStatusSync(phase)`
factory instead. The publish-time analyzer now rejects that shape: it looks for `defineDurable` in
`/workflow.ts` only, and refuses with `missing-define-durable`. So the factory published in August
but would have failed on its next republish.

## Workflow

```mermaid
flowchart TD
  T["🔔 eSignatures<br/><i>contract_sent_to_signer</i> / <i>contract_signed</i>"] --> P{"payload empty?"}
  P -- yes --> SKIP(["skip — empty-payload"])
  P -- no --> ID["🔑 contract id<br/><i>.contract.id OR .id — the triggers differ</i>"]
  ID --> TBL{"mapping row found?"}
  TBL -- no --> URLQ{"🔎 pipeline eSignatures contract<br/>contains the id?"}
  URLQ -- "none" --> SKIP2(["skip — no-mapping-row<br/><i>not one of ours</i>"])
  URLQ -- "2+" --> ERR(["❌ throw — ambiguous"])
  URLQ -- "1" --> BF["🗂 backfill mapping row"] --> RP
  TBL -- yes --> TY{"Agreement Type<br/>recognised?"}
  TY -- no --> SKIP3(["skip — unknown-agreement-type"])
  TY -- yes --> RP["📖 read the page"]
  RP --> IN{"in Agreement Pipeline<br/>and not trashed?"}
  IN -- no --> ERR2(["❌ throw — not a pipeline row"])
  IN -- yes --> S0["📝 Status → Sent for signature / Signed<br/>+ Sent date / Signed date (SGT)"]
  S0 --> SD{"sent, Counterparty type = Client<br/>and a Deal linked?"}
  SD -- yes --> DEAL["📝 Deal Status → In signing"] --> DONE
  SD -- no --> DONE["✅ done<br/><i>signed: pdfSkipped, the Gmail chain files it</i>"]
```

## Agreement Pipeline

TKT-1085 split agreements into **Agreement Pipeline** (data source
`42491b07-11ac-8198-b685-000bf23f6e17`, rows we draft, AGR ids) and the **Signed Agreement Register**
(executed copies, `eb0a6e70-5cf7-4817-8140-d0e44d3ec396`). This Zap writes only the pipeline, never the
register.

- **Mapping rows.** [`agreement-send-for-signing`](../agreement-send-for-signing/) (TKT-1088) writes the
  mapping row with Agreement Type `Agreement`, the pipeline page id and the contract id, puts the draft
  link in `eSignatures contract` and sets Status `Ready to send`. This Zap owns `Sent for signature` and
  `Signed`, and stamps `Sent date` / `Signed date` (SGT).
- **Old mapping rows still resolve.** Rows written by the retired send Zaps say `SOW`, `Project
  Addendum` or `NDA`. Page ids survive a move between databases, and every one of those records was
  moved into the pipeline (TKT-1091, CarTimes last on 2026-12-04), so they are handled as pipeline rows.
  The output carries `mappedType` when the label isn't `Agreement`.
- **The page must be in the pipeline.** Every run reads the record (`read-page`). A page in any other
  data source, or in the trash, **throws**: it is a real contract event we can no longer place, and a
  silent skip would hide it. Fix it by moving the row into the pipeline (or correcting the mapping row),
  then replay.
- **Deal on send.** When the row has a `Deals` relation **and** `Counterparty type` is `Client`, the
  first linked Deal moves to `In signing`. Other types (Consultant, Vendor, …) never touch a Deal, and
  the run output says why in `dealSkipped`. [`sow-signed-to-deal-won`](../sow-signed-to-deal-won/) sets
  `Closed Won` on signature. This used to happen in the send Zap at draft time, which was too early: a
  draft is often exported as a PDF for client review long before it is sent (moved 2026-11-25).
- **No PDF (Dennis, 2026-11-26).** The pipeline has no files property. The executed PDF eSignatures
  emails to each signer is filed by [`gmail-attachments-to-drive-by-type`](../gmail-attachments-to-drive-by-type/)
  into the Signed Agreements folder, [`drive-signed-agreement-to-notion`](../drive-signed-agreement-to-notion/)
  creates the register row, and the Agreement File Analyzer agent links it to the pipeline row by the
  AGR reference in the document. A second copy would create a second register row, so a signed run
  returns `pdfSkipped: "pdf-filed-by-gmail-chain"` and downloads nothing.

## The two triggers disagree about the contract id

`contract_sent_to_signer` nests it at `.contract.id`; `contract_signed` delivers it flat at `.id`.
`extractContractId` reads **both** paths rather than branching on which deployment it is, so neither
can be broken by the asymmetry and a hand-built replay payload works either way.

## Legacy branches (removed 2026-12-04)

Until the TKT-1092 cutover, a `TYPES` table also drove the old SOWs, Project Addendums and NDAs
databases, each with its own status names (`Sent for signing` / `Executed` on addendums, `Sent` on
NDAs), and the signed phase filed the executed PDF on those records: download the 72-hour presigned
URL from the payload, a Notion `single_part` upload, attach to `Signed PDF` / `Executed Agreement`, all
in one never-throwing `ctx.step`. Notion won't re-host an external URL in a files property, and its
`external_url` upload mode fails because S3 answers the `HEAD` probe with 403, which is why the bytes
had to come through the Zap. That code is in git history (last in `shared.ts` before the TKT-1092 PR)
if a files property ever comes back.

## A Table miss falls back to the contract URL, then skips

Only the send flows write mapping rows, so a contract created any other way (in the eSignatures UI,
or with the Zapier eSignatures *Create Contract* action) used to skip with `no-mapping-row` even when
it belonged to a real record. That happened to the Sakana AI Vanta amendment on 2026-11-02, which had
to be replayed by hand inside the PDF URL's 72-hour window.

Since then a miss queries Agreement Pipeline for a row whose `eSignatures contract` contains the
contract id (before TKT-1092 it queried all four agreement databases). eSignatures puts the id in the
path of both link forms (`/contracts/<id>` and `/draft_contracts/<id>/edit`), and ids are UUIDs, so
`url.contains` cannot match another contract.

- **One match:** use it, and backfill the mapping row so later events resolve from the Table. The
  backfill is find-then-create inside its step, so a retry reuses a row that already landed.
- **More than one:** throw. Two records claiming one contract is a data problem, and guessing would
  move the wrong record.
- **None:** log and return `{skipped: "no-mapping-row"}`. The classic Zap's lookup failed on a miss
  (`_zap_search_success_on_miss: false`), which turned every unrelated contract into an error alert.

**For a contract created outside the send flow to resolve, paste its eSignatures link into the
pipeline row's `eSignatures contract` property before it is signed.**

## Verification

Verified 2026-08-04 with `run-durable`.

| Case | Result |
| --- | --- |
| `contract_signed`, real record | Contract `28e9b5ff…` → the live NUS (LKYSPP) addendum. Status `Executed`; PDF filed into `Executed Agreement` — 154643 bytes, `{type:"file"}` on `prod-files-secure`, name truncated to exactly 100 chars. **This fixed real missing data**: the record was already `Executed` from the classic Zap but had never had its PDF filed. |
| `contract_signed`, fallback extraction | URL at `some_unexpected_wrapper.documents[0].totally_unknown_key` still found and filed. |
| `contract_sent_to_signer`, main path | Nested `{"contract":{"id":…}}` payload resolved, `agreementType: SOW`, Status `Sent for signature`. |
| Empty ping | `{"skipped":"empty-payload"}` on both deployments, no error raised. |
| Types | `npm run build` (tsc, durable 0.12.3 + sdk 0.93.0 at the time) | Clean |

Re-verified 2026-09-28 after adding NDAs and restructuring the entry files (deployed deps, durable
0.12.3 + sdk 0.93.0):

| Case | Result |
| --- | --- |
| `validate-workflow` on the new entry-file shape (probe) | No issues; the old factory shape gives `missing-define-durable` |
| `contract_sent_to_signer`, scratch NDA row + scratch mapping row | `agreementType: NDA`, Status `Sent`, `Sent Date` = 2026-09-28 |
| `contract_signed`, same scratch row, no PDF in payload | Status `Signed`, `Signed Date` = 2026-09-28, `pdfError: extract-url` (expected) |
| Unknown contract id | `{"skipped":"no-mapping-row"}` |
| Raw status PATCH on a real SOW and a real Project Addendum (current value written back) | Accepted, value unchanged |
| Types | `npm run build` and strict tsc | Clean |

The scratch NDA page was trashed and its mapping row deleted afterwards.

Verified 2026-11-02 for the URL fallback, with `run-durable` on the deployed deps:

| Case | Result |
| --- | --- |
| `contract_signed`, Sakana AI SOW, mapping row deleted first, PDF URL removed from the payload | `resolvedVia: "notion-url"`, SOW found from `eSignature contract`, row backfilled; Status already `Signed`, so unchanged; `pdfError: extract-url` as expected, so the filed PDF was untouched |
| Unknown contract id | `{"skipped":"no-mapping-row"}` |
| Empty ping | `{"skipped":"empty-payload"}` |
| `url.contains` filter on all three data sources' URL properties | Accepted; returns the record on SOWs and NDAs |
| Types | strict tsc with `--noUnusedLocals` | Clean |

Verified 2026-11-27 for TKT-1089, with `run-durable` on SDK 0.115.1 / durable 0.14.1 (no writes):

| Case | Result |
| --- | --- |
| Unknown contract id, both deployments | Table miss, URL fallback across all four data sources (incl. the pipeline's `eSignatures contract` filter) accepted, `{"skipped":"no-mapping-row"}` |
| CarTimes SOW mapping row | Resolves `SOW` → page `42391b07…2a63`, whose parent is the SOWs data source, so the read-page check keeps `SOW` |
| Agreement Pipeline schema via the `notion_wf` connection | Readable after the move to the restricted teamspace; `Status` options, `Sent date`, `Signed date`, `eSignatures contract`, `Category` (since renamed `Counterparty type`), `Deals` all as coded |
| Types, analyzer | strict tsc with `--noUnusedLocals` clean; `validate-workflow` no issues on both entry files |

**Not yet verified live:** a real pipeline send and signature (status, dates, Deal move, no PDF).

Checked 2026-12-04 for TKT-1092 (legacy branches removed): strict tsc with `--noUnusedLocals` clean
on both entry files. The SOWs, Project Addendums and NDAs data sources were empty when the branches
were removed.

## Cost

About 2 real runs a month per deployment (3 sent and 4 signed runs between 2026-10-05 and
2026-11-27, from `list-workflow-runs`). Table reads are free.

| Path | Tasks per run |
| --- | --- |
| Empty ping | 0 |
| Table miss with nothing found | 1 (the pipeline URL query) |
| Sent, Client row with a Deal | 3: read page, status PATCH, Deal PATCH |
| Sent, no Deal or not Client | 2: read page, status PATCH |
| Signed | 2: read page, status PATCH (no PDF) |
| Table miss resolved by URL | add 1 query; the backfill write is a free Table call |

So roughly 5 to 10 tasks a month.

## Outage: 2026-09-28 to 2026-10-05

Neither deployment received a real event after the 2026-09-28 republish. The first real NDA send
on 2026-10-05 reached the signer, but the sent workflow never ran. The
trigger still reported `active`. Toggling both workflows off and on then failed outright: Zapier
disabled both with `trigger_claim_failed` / `Trigger initialization failed.`

The likely cause is the trigger pin: `zap.json` pinned `EsignaturesioCLIAPI@1.3.17` while the
connection had moved on to `1.4.2`. Both triggers still exist in `1.4.2` with zero input fields, so
the pin was bumped and both deployments republished. The affected record was fixed by replaying the
sent workflow by hand with `{"contract":{"id":…}}`.

**If a send or signature doesn't move a record, run `get-workflow` and check `disabled_reason` and
the trigger `status`.** A trigger reporting `active` did not mean events were arriving here. To fix a
record, replay with `trigger-workflow <id> --input '{"contract":{"id":"<contract id>"}}'`.

## Maintainer notes

- **Property names live in one config object (`PIPELINE`)**: `Sent for signature` / `Signed`,
  `Sent date` / `Signed date` (lowercase d), `eSignatures contract`, `Deals`, `Counterparty type`. A
  mismatch fails silently, so change them there only. Dates are today in Singapore time from a
  `ctx.step` clock read.
- **Runtime:** SDK 0.115.1 / durable 0.14.1 since TKT-1089 (from 0.93.0 / 0.12.3; Zapier refuses
  publishes below SDK 0.107.0).
- **The status is written with a raw `PATCH /v1/pages`** (`{Status: {status: {name}}}`), not
  `update_database_item`, since 2026-09-28. The action's schema cache lags schema changes. The
  pipeline's `Status` is `status`-type. A replayed property PATCH lands in the same state, so the step's default retries are
  safe.
- The eSignatures connection is bound as the **trigger's** `authentication_id`, not as a workflow
  connection — no eSignatures action is called here. The triggers live on the *public*
  `EsignaturesioCLIAPI` app, while [`esignatures-send-for-signing`](../esignatures-send-for-signing/)
  calls actions on the *private* `App236843CLIAPI`; that app has no usable trigger.
- Both triggers take **zero input fields**, so there is nothing to configure and nothing that can be
  mis-shaped into a silent claim failure.
- The mapping Table is read here and written only to backfill a row the URL fallback resolved.
  [`agreement-send-for-signing`](../agreement-send-for-signing/) owns it and writes `Agreement` rows.
  Older `SOW`, `Project Addendum` and `NDA` rows stay as they are (see above).
