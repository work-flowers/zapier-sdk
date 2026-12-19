# spot-project-request-to-notion

An **accepted project request** in the Zapier **Solution Partner Operations Tool** (SPOT) — an inbound brief from the [partner directory](https://zapier.com/partnerdirectory/) or a Zapier Sales match that Dennis has accepted in the portal — becomes a **Contact**, a **Company** and a **Deal** in the Notion CRM, upserted rather than duplicated, with the request's raw payload preserved on the Deal page.

Third workflow against the same private partner app. Its siblings are [`register-zapier-partner-lead`](../register-zapier-partner-lead/) (push a company *to* Zapier as a referral lead) and [`zapier-partner-lead-status-to-notion`](../zapier-partner-lead-status-to-notion/) (track what Zapier does with it). This one runs the other way: an inbound opportunity Zapier hands *us*.

Since 2026-12-19 the `request-trigger` deployment of [`zapier-partner-lead-status-to-notion`](../zapier-partner-lead-status-to-notion/) runs on this same trigger and writes the request's row in **Partner Leads**, five minutes later, reading the Deal/Contact/Company this Zap records in the *SPOT Project Requests* Table. Keep that Table's columns stable.

**Status:** ✅ Published and enabled. 🎉 **2026-09-14: the trigger fired automatically on a real `Pending → Accepted` transition for the first time** (Well Organised, request `02700000000006L00hE`) — the `Pending` poll at 06:04Z skipped on the sentinel, and a *second* run fired at 06:32Z carrying the accepted identity. This is the first confirmation that **SPOT `1.5.2` fixed the dedupe defect** that had made acceptances undeliverable — the whole reason for the manual-replay workaround below. **That run failed** on a workflow bug (`First Contacted` — a Contacts property that does not exist), now fixed and deployed (version `01a09ec2-…`); see [The First Contacted bug](#the-first-contacted-bug-2026-09-14). Well Organised was **re-filed by manual replay** the same day (durable run `01a09ec3-1bca-…` — reused Company `3db9…8136`, created Contact `3db9…8110` and Deal `3db9…8148`). **The [reconciliation sweep](../spot-accepted-sweep-to-notion/) backstop was retired on 2026-12-15**: the trigger has filed every acceptance since Well Organised on its own.

Historically (before 1.5.2) ⚠️ **acceptances did not reach it automatically** — the 2026-08-18 trigger swap did **not** fix the "fires once, at `Pending`" problem, so accepted requests were filed by manual replay. Confirmed 2026-08-24 against Commercial Laundry Solutions. See [⚠️ 2026-08-24: the swap did not fix acceptance delivery](#-2026-08-24-the-swap-did-not-fix-acceptance-delivery--acceptances-still-must-be-filed-by-hand) for the full history.

**Zapier shipped a fix — re-pinning `1.5.1 → 1.5.2` (2026-08-26):** the `1.5.0 → 1.5.1` pin was a confirmed dead end (Zapier Product Escalations verified 1.5.1 keeps the same dedupe field), but they then **merged and approved a fix** (ticket `9NPEKP-739EJ`), and SPOT app **`1.5.2`** appeared — almost certainly carrying it. This change re-pins the trigger to `@1.5.2` by editing `trigger.selected_api` and letting the merge pipeline republish (a `zap.json` trigger change is compared against the deployed trigger and the declared one wins — the sanctioned, no-CLI way to change a trigger). **Still unverified on our deployment** until the next real `Pending → Accepted` fires a run; per Zapier's cutover note the workflow is toggled off→on after re-pin to reset the polling dedupe table. The **[reconciliation sweep](../spot-accepted-sweep-to-notion/)** (live, **daily** — trimmed from hourly 2026-08-26 to save tasks) **stays enabled as the backstop** until a real acceptance is observed to fire this trigger — only then is the sweep retired. The manual-replay runbook below remains for immediate one-offs.

Swapped 2026-08-18 from `new_project_request` to `updated_project_request` ("Project Request Stage Change"), with the workflow gated to file **only at stage `Accepted`** — see [Why the trigger was swapped](#why-the-trigger-was-swapped). Cutover completed 2026-08-18T12:14Z via the out-of-band `--trigger` publish (version `01a014cb-165c-…`, `triggers[0]` verified `active` on the new trigger). It took two attempts: the PR #113 pipeline run was approved while the first cutover publish was in flight and republished the old trigger over it thirty seconds later — if a trigger ever needs swapping again, **let the pipeline run finish first**, then publish with `--trigger`.

The original trigger fired three times (2026-08-06 Doecke Electrical, 2026-08-14 USA Bath, 2026-08-18 Yanolja Cloud Solution), each at stage `Pending` with identity withheld, and each skipped — see [The first run](#the-first-run) for why the skip was the correct behaviour and what it taught. What it could never do is fire *again* when a request was accepted, which is the whole point of the workflow; the Yanolja acceptance proved that and forced the swap. Yanolja itself was filed by a manual replay on 2026-08-18 (durable run `01a014b3-ea87-…` — Company `3c091b07-11ac-812c-…`, Contact `3c091b07-11ac-8140-…`, Deal `3c091b07-11ac-810b-…`).

| | |
| --- | --- |
| Workflow | `019fb61c-c04e-7783-90ba-37a70bc3415c` ([editor](https://zapier.com/durables-editor/019fb61c-c04e-7783-90ba-37a70bc3415c)) |
| Version | `01a03649-c796-7f94-acf5-e1e5097d4ead` (published 2026-08-25, the 1.5.1 pin; supersedes `01a014cb-165c-…` and the earlier raced versions) |
| Visibility | **account-visible** (`is_private: false`, repo rule 8) |
| Trigger | `App227952CLIAPI@1.5.2` / `updated_project_request`, `status: active`, `error: null` (re-pinned 2026-08-26 for Zapier's dedup fix) |
| Dedupe Table | `01KYV1R8BWAZ697HQ8P1QV80AF` — *SPOT Project Requests*, keyed on the **bare request id**, one row per request across all its stage events |

## Why the trigger was swapped

`new_project_request` dedupes on the **bare request id**, so it fires **exactly once per request — at creation, stage `Pending`, while SPOT still withholds the client's identity** behind sentinel prose ("Please accept or secure the lead to see the email."). Every one of its three runs skipped on the sentinel, correctly. When a request later changed stage — both older ones to `Declined`, Yanolja to `Accepted` **with the real email and names revealed** — the trigger stayed silent: the record changed but was not *created*. So the one event this workflow exists for, an acceptance carrying a fileable identity, could never reach it. (An earlier revision of this README claimed a later stage-change run could pick an unfiled request up; that was wrong.)

`updated_project_request` *appeared* to dedupe on `<request id>_<lead_stage_modified_on>`, so the swap assumed it would fire **once per stage transition**, including the request's creation (its first stage event). **That assumption turned out to be wrong in production — see [⚠️ 2026-08-24](#-2026-08-24-the-swap-did-not-fix-acceptance-delivery--acceptances-still-must-be-filed-by-hand).** The composite `id` does advance in the read-action snapshot, but the deployed polling engine treats a request as already-seen after its first (`Pending`) run and never re-fires it on a later stage change. The workflow's stage gate is still correct — only `Accepted` files; `Pending`, `Declined`, `Expired`, `Secured`, `Lost`, `Abandoned` skip immediately (Declined/Expired create nothing in the CRM by decision of 2026-08-07 — see `zap.json`) — it just never receives the `Accepted` event, so acceptances are filed by manual replay until a real delivery fix ships.

This supersedes the two-workflow split proposed in [`two-trigger-design.md`](two-trigger-design.md): the question that blocked it — does an accepted payload actually carry the contact email? — was answered **yes** by the Yanolja acceptance, and with the full record delivered on every stage event, a second workflow buys nothing a stage gate doesn't. What the swap deliberately does *not* keep from that proposal is the Pending-request **alert** (the 24-hour acceptance fuse); if that's wanted, it's a separate, small addition.

## ⚠️ 2026-08-24: the swap did not fix acceptance delivery — acceptances still must be filed by hand

The premise of the [trigger swap](#why-the-trigger-was-swapped) — that `updated_project_request` dedupes on the composite `<request id>_<lead_stage_modified_on>` and therefore **fires a run on every stage transition** — is **empirically false as deployed**. The composite id *does* advance (visible by running the trigger as a read action), but Zapier's polling engine for this trigger deduplicates on the **underlying request**, not on that composite `id`: once a request has fired once — at creation, stage `Pending` — **no later stage change re-fires it**. That is exactly the failure mode `new_project_request` had. The "verification" behind the swap was (a) the read-action snapshot showing the id advance and (b) the Yanolja *manual replay* — neither is a trigger-fired acceptance run, and no such run has ever occurred.

**Evidence (all on the swapped version `01a014cb`):**

| Request | Pending run (at creation) | Later stage | Run for the later stage? |
| --- | --- | --- | --- |
| BMC Tooling `…003u00hE` | ✅ `01a03390`, 2026-08-24 11:38Z | → Declined 11:41Z | ❌ none — and a poll demonstrably ran at 19:28Z (it produced Commercial's Pending run), 8 h later, without firing it |
| Commercial Laundry `…003A00hE` | ✅ `01a0353e`, 2026-08-24 19:28Z | → **Accepted** 23:06Z | ❌ none, 45+ min later — filed by manual replay (below) |

The BMC row is the clincher: a poll certainly happened *after* its Declined transition (it produced Commercial's Pending run), yet BMC's changed composite id never fired. So this is not poll latency — the request is simply treated as already-seen.

This is a defect on the **Zapier/SPOT side** (the app trigger's dedup, or the durable poller), **not** in `workflow.ts`: the durable is correct and, handed an accepted payload, files exactly as designed (see the replay below). A real fix therefore cannot be a tweak to this file — it needs a different delivery mechanism (e.g. a scheduled reconciliation sweep that lists `find_project_request` and files any `Accepted`-but-unfiled request, or a serializing front door). **Scoped but deferred** (Dennis, 2026-08-24: document the workaround now, design the fix separately).

**Confirmed by Zapier Product Escalations (2026-08-26, ticket `9NPEKP-739EJ`).** They pulled the deduplication logs for this workflow's trigger subscription and verified the exact mechanism:

- **The poller dedupes on `project_request_id`, not the composite `id`.** The `updated_project_request` trigger's output-field config marks `project_request_id` as the **primary key**, and on Zapier's platform a primary output field **overrides** the root-level `id` as the dedupe key. So the composite `id` is delivered in the payload but **never consulted** for deduplication → a request can only fire once, at first sighting. Same for classic and next-gen workflows (not a workflow-type difference) — which is why our read/test-trigger always showed the advanced ids (manual reads bypass dedup entirely).
- **1.5.1 does not fix it.** Our 1.5.1 test subscription shows the same dedupe field in their logs, and 1.5.1's changes don't touch this trigger.
- **The fix is on Zapier's side** (they own SPOT); escalated to the owning team, **no timeline**. Zapier's own recommended workaround is the manual replay or a **scheduled reconciliation sweep** — which is why we built [`spot-accepted-sweep-to-notion`](../spot-accepted-sweep-to-notion/).
- **Cutover note for when a fixed trigger ships:** pin to it and **toggle the workflow off then on** so it starts a *fresh* dedupe table; pre-fix stage changes will **not** fire retroactively (the first poll of a new subscription seeds the dedupe table without triggering).

### Manual-replay runbook (until a real fix ships)

When an acceptance email arrives but no Deal appears, file it by hand. The durable is idempotent (dedupe Table + upsert-shaped, find-first writes), so a replay reuses the existing Company/Contact and writes at most one Deal:

1. **Get the accepted payload from SPOT** — `find_project_request` with `id = <request id>` (or run `updated_project_request` as a read action). Confirm `lead_stage: "Accepted"` and a real `email` (not the "accept or secure the lead" sentinel).
2. **Replay the durable with that payload as input** — CLI `zapier-sdk --experimental trigger-workflow 019fb61c-… --input '<payload>'`, or MCP `run_workflow` with `input: <payload>`. Include the full record: `project_request_id`, `email`, `first_name`, `last_name`, `company`, `website`, `lead_stage: "Accepted"`, etc. (`run_workflow` with no `input` runs an empty payload and just skips on the no-email guard — harmless, but it files nothing.)
3. **Check the run output** — `contactVia`/`companyVia` should be a *found* path (`email-table`, `mirror-table`, `contact-relation`, `notion-website`); `created` means a new record was minted, so look for a duplicate. Confirm `dealPageId` is set and `index-request` wrote the dedupe row (so a late trigger re-fire, if one ever comes, is a no-op).

### Filed by replay

- **Commercial Laundry Solutions** `02700000000003A00hE`, accepted 2026-08-24 23:06:50Z. Replayed 23:53Z (durable run `01a03631-0f37-…`). Reused the existing Company `3c691b07-11ac-81ea-…` (Copperwood Holdings Pty Ltd t/a Commercial Laundry Solutions, `COM-812`, matched via the contact relation) and Contact `3c691b07-11ac-8154-…` (Leonard Mwenda, matched via the email Table); filled its blank Last Name / Country / Lead Source (the run's `filled` list also named `First Contacted`, but that property does not exist on Contacts — see [The First Contacted bug](#the-first-contacted-bug-2026-09-14); the patch path evidently tolerated the non-existent key where the create path did not); created Deal `3c691b07-11ac-8174-…` at `Lead`; wrote the dedupe row. The enriched Company + Contact already existed because the introduction email had been processed by the email→CRM pipeline ~30 min after acceptance — only the Deal was missing, since creating it is this Zap's job alone.
- **Yanolja Cloud Solution** `02700000000002X00hE`, accepted 2026-08-18 — filed by manual replay the same day (durable run `01a014b3-ea87-…`). This was originally read as a one-off caused by the *old* trigger; the Commercial Laundry case shows it is the steady-state behaviour of the swapped trigger too.

## The First Contacted bug (2026-09-14)

The first request the trigger ever delivered on acceptance — **Well Organised** (`02700000000006L00hE`, Charlie Evans, `charlie@wellorganised.com.au`), a Directory match accepted 2026-09-14 06:31Z — **failed at the `contact-create` step**:

```
Action execution failed: First Contacted is not a property that exists.
  (NotionCLIAPI / create_database_item, step "contact-create")
```

`resolveContact`'s create path wrote `properties|||First Contacted|||date__start`, and the patch path wrote a `First Contacted` date, but **Contacts has no such property.** The live data-source schema (`21991b07-11ac-81a6-a894-000be4a09a67`) carries only `Last Contacted`, a read-only formula — there is no writable "first contacted" date field. The property was one of the `properties|||…` key forms listed as *unproven* below; every prior run had either skipped (no email) or reused an existing contact, so the create path was never exercised until a real acceptance was finally delivered. Fixed by removing both writes; `created_on` is still captured on the dedupe Table and the Deal page body.

**The sibling sweep [`spot-accepted-sweep-to-notion`](../spot-accepted-sweep-to-notion/) shared the identical bug** (same `resolveContact` code) and was fixed in the same change. It runs daily at 01:00Z and had not yet reached Well Organised (accepted at 06:31Z, after that day's sweep), so it never actually failed on it — but its next run would have.

### State left behind, and the re-file — done 2026-09-14

The failed run created the **Company** (`Well Organised`, `3db91b07-11ac-8136-…`) before dying at contact-create; **no Contact, no Deal, no dedupe row** were written (the dedupe row is written last). After the fix deployed (version `01a09ec2-…`), Well Organised was **re-filed by manual replay** (durable run `01a09ec3-1bca-…`): `companyVia: notion-website` **reused** the existing Company `3db9…8136` via the live Website query (no duplicate), created Contact `3db9…8110` (Charlie Evans) and Deal `3db9…8148` at `Lead`, indexed the email, and wrote the dedupe row (`index-request → indexed: true`) so any later re-fire or sweep is a no-op.

## The first run

Request `02700000000002800hE`, stage `Pending`, run `019fd7e6-f307-…`:

```json
{
  "id": "02700000000002800hE", "type": "match", "source": "Zapier Sales",
  "lead_stage": "Pending",
  "email":      "Please accept or secure the lead to see the email.",
  "first_name": "Please accept or secure the lead to see the first name.",
  "last_name":  "Please accept or secure the lead to see the last name.",
  "company": "Doecke Electrical", "website": "www.doeckeelectrical.com.au",
  "company_size": "1-10", "industry": "Retail & Wholesale",
  "location": "Oceania (Australia & New Zealand)",
  "timezone": "UTC+10:00 (Sydney/Melbourne)", "budget": "$0 - $250",
  "service_requested": "", "tool_requested": "",
  "project_description": "Hi I would love some help creating a zap from email to aroflow to monday.com please, it is not working as required"
}
```

Result: `{"skipped": true, "reason": "payload carried no usable email address"}`, `operations: []` — **no Notion write, no dedupe row**, so the request stays unfiled. (This section originally concluded "a later stage-change run can still pick it up" — **false** under `new_project_request`, which never re-fires; that gap is what the 2026-08-18 trigger swap closes.)

Three things it taught us, all now fixed in `workflow.ts`:

1. **Identity is withheld with prose, not empty fields.** The run skipped only because that email sentence has no `@` and fails `EMAIL_RE`. The two *name* sentences are ordinary non-empty strings — `firstString` took them — so had the address ever parsed, the Contact and Deal would have been titled *"Please accept or secure the lead to see the first name. Please accept or secure the lead to see the last name."* Now matched explicitly by `SENTINEL_RE` / `firstRealString`.
2. **Four candidate lists missed**, each silently emptying a field the payload was carrying: `country` ← **`location`**, `apps` ← **`tool_requested`**, `servicesNeeded` ← **`service_requested`**, `stage` ← **`lead_stage`**.
3. **Three value vocabularies disagree with Notion's.** `company_size: "1-10"` → `1-49`; `industry: "Retail & Wholesale"` → `Retail`; `location` is a *region* naming two countries, so the country now falls back to the website ccTLD (`.com.au` → Australia). All three were dropped by the guards — correct, no select option was minted, but three fields would have landed empty.

Note `source: "Zapier Sales"` / `type: "match"`: an internal sales referral competing against other partners, **not** a directory lead. Both sources feed this one trigger, which is why the PartnerPage-derived candidate spellings are kept rather than collapsed to the observed ones.

The design consequence — that a Pending request has nothing to build a Contact from, and needs a second workflow on `updated_project_request` — is worked up in [`two-trigger-design.md`](two-trigger-design.md).

## The decline experiment

The same request was **declined in the portal on 2026-08-07T00:49:43**, deliberately, to find out what a stage change looks like. It turned most of the design from inference into observation:

- **`updated_project_request`'s `id` is a composite** — `<project_request_id>_<lead_stage_modified_on>` — and in the read-action snapshot it advanced from `…_2026-08-06T16:26:47` to `…_2026-08-07T00:49:43`. This section originally concluded "a new id is a new run"; **that inference was wrong** — the deployed poller does not fire on the advanced id for an already-seen request (see [⚠️ 2026-08-24](#-2026-08-24-the-swap-did-not-fix-acceptance-delivery--acceptances-still-must-be-filed-by-hand)). The advance is real in the snapshot; the poll dedup ignores it.
- **It delivers the full record**, not a delta — plus `lead_stage_modified_on`.
- **⚠️ That composite breaks `extractRequest`.** It reads `firstString(r.id, r.project_request_id, …)`; on *this* trigger `r.id` is the composite, so a workflow reusing it unchanged would never match the `Request Id` column and would mint a duplicate Deal per stage change. The second workflow must read `project_request_id` first. **Not a bug in this Zap** — on `new_project_request` the order is correct, and changing it here would re-diverge the repo from deployed.
- **Declining reveals nothing.** The identity fields were still sentinels afterwards, consistent with "accept **or secure**".
- **The record survives.** `find_project_request` still returns it, so declined requests stay countable.
- **`new_project_request` correctly did not re-fire** — runs stayed at 1. The record changed but was not created, which is exactly the gap the second workflow closes.

**Policy:** a declined or expired request creates nothing in the CRM (Dennis, 2026-08-07) — those records would be largely useless. The Table row is still written so the decline is countable.

## What is verified, and what is not

**Verified:** the trigger exists, takes no configuration, is reachable on the work.flowers partner connection (`02a5085e-…`), and now demonstrably fires within a minute of a request being created.

**Historic — why it sat empty until 2026-08-06.** Every project-request endpoint polled empty, checked repeatedly on 2026-07-31 — including after a real directory request had already arrived:

| Probe | Result |
| --- | --- |
| `new_project_request` (the trigger, run as a read action) | `{"results": []}` |
| `updated_project_request` (its stage-change sibling) | `{"results": []}` |
| `find_project_request`, no filter — "leave blank to … return all project requests" | `{"results": []}` |
| `find_project_request`, `email` = a converted client's address | `{"results": []}` |
| **Control:** `referral_lead_status_change` on the same connection | **247 leads, 118 KB** — the connection genuinely reads the partner account |

The control matters: empty is the account's real state, not a broken credential.

### Historic: how the field set was derived before any payload existed

*(Superseded by [The first run](#the-first-run) — the real key spellings are now known. Kept because it explains why the candidate lists look the way they do, and because a **directory**-sourced request may still arrive in this vocabulary: the one real request so far came from `source: "Zapier Sales"`.)*

The delivery path being replaced tells us what the directory form collects. PartnerPage's "New contact request from Zapier" email (see below) lists it in full:

> First name · Last name · Email · Company name · Website · Phone number · Comments — then a **Request Details** table: Tools you are trying to connect · Your Country · Your Time Zone · Services needed · Project Budget · Zapier account email

That is the same underlying request object, so `extractRequest` is mapped against a **real field set** rather than guesswork. It changed three things versus the first draft:

1. **A phone number exists** — Contacts has `Primary Phone`, so it is mapped.
2. **The brief is called `Comments`**, not a description — now the first candidate key.
3. **The Zapier account email is a separate field from the contact email.** That is the useful one: it is exactly the input `register-zapier-partner-lead` needs, so a company this workflow creates lands with `Account Owner Email Override` already set and is immediately registerable from the Notion **Register Lead** button.

What remains unknown is only the **key spellings**. Each field is read from a list of candidate snake_case spellings in the style this app uses for `referral_lead_status_change`; a miss leaves a property empty rather than writing a wrong value; and the raw payload is preserved verbatim on the Deal page, in the request Table row and in the run output, so the first real request settles every spelling at once. A bare `title` key is deliberately read into nothing — it could be the person's job title or the project's name, and guessing wrong is a real data error.

**Two vocabularies for one concept, worth flagging:** Companies stores `Country` as ISO alpha-2 with eight options; Contacts stores full names with 64. The form supplies a full name ("United States"), so Companies gets it mapped down to `US` while Contacts takes it as-is. Writing the full name to Companies would silently mint a ninth option next to `US`.

## Where this came from: the last PartnerPage request, 2026-07-31

The morning this was designed, a real directory request arrived — as an email, because the cutover had not happened yet. It is the evidence behind the field set above, and it exposed something worse.

- **From** `no-reply@partnerpage.io`, subject **"New contact request from Zapier"**, `2026-07-30T23:02:49Z` (07:02 SGT).
- PartnerPage — the vendor behind the directory — calls it a **contact request**. SPOT calls its object a **project request**. After the cutover these should be the same thing arriving by a different road; before it, they were not, which is why SPOT stayed empty.
- A hidden `<input name="lead_id">` held a UUID, repeated in the "Update status" link with the solution-profile and partner ids.
- Gmail labels these **`Zapier Partner Leads`** (`Label_29`) — **15 messages, 14 threads** of history.

### The classic Zap that handles this today is broken

One minute after that email, Zapier sent `[ALERT] Possible error on your **Add Zapier Directory Leads to Contacts DB** Zap`:

> Notion — `Pipeline Stage is not a property that exists.`

There is no `Pipeline Stage` on Contacts, Companies **or** Deals. Deals has `Status` (a `status`-type property), so this looks like a rename the Zap was never updated for.

**Provenance, stated precisely:** that Zap has never been inspected. The evidence is the Zapier alert email in Gmail, which names the Zap and quotes its error summary — nothing more. What *is* directly confirmed is that it is **not a Durable**: all 30 durables on the account were enumerated via `list_workflows` and it is absent, so it is one of the classic Zaps. Classic Zaps cannot be listed or read from this repo's tooling at all — neither the SDK CLI's workflow commands nor the Zapier MCP connector expose them, both being Durables-only. So its trigger, its steps and which data source it writes `Pipeline Stage` to are all unknown here and need a look in the Zapier UI.

Confirmed in the CRM: **nothing landed** for that request. No contact matching the requester's address or name; newest Deal was Sea Group from `2026-07-28`; newest Company EBER from `2026-07-30 09:48`.

### Declining is a CRM action, not an intake filter

That request was declined in PartnerPage and nothing was recorded, which is exactly the gap this workflow closes. **The policy is to register every request** — Contact, Company and Deal — and let a human mark the Deal `Declined` in Notion if it is not worth pursuing. Notion's own description of that option is "deals that we have chosen to walk away from", which is precisely the semantics.

This is why there is **no adoption gate** here, unlike [`zapier-partner-lead-status-to-notion`](../zapier-partner-lead-status-to-notion/), which gates hard because its trigger's history is one bulk submission of ~247 event attendees. A directory request is one person who wrote a brief, and a declined one is worth a record.

It also sets a hard constraint the code honours: **nothing ever writes `Status` on a Deal that already exists.** `createDeal` only ever creates, and the request-id dedupe makes a re-delivery or a retry a no-op — so a Deal moved to `Declined` (or `Closed Won`) can never be dragged back to `Lead`.

## What it does

```mermaid
flowchart TD
    A["SPOT: Project Request Stage Change<br/>(polling trigger, one run<br/>per stage transition)"] --> A1{"stage =<br/>Accepted?"}
    A1 -- "no (Pending / Declined /<br/>Expired / Secured / Lost /<br/>Abandoned)" --> A0(["skip — only an acceptance<br/>is filed"])
    A1 -- yes --> B{"dedupe Table<br/>configured?"}
    B -- no --> B0(["refuse — dedupe store<br/>not configured"])
    B -- yes --> C{"usable email?"}
    C -- no --> C0(["skip — nothing to key a Contact on"])
    C -- yes --> D{"Request Id already<br/>in the request Table?"}
    D -- yes --> D0(["skip — already filed<br/>0 tasks"])
    D -- no --> E["domain = request website,<br/>else the email host<br/>(freemail ⇒ no domain)"]
    E --> F["peek: email → Contact page id<br/>(email Table, free)"]
    F --> G{"Company?"}
    G -- "1. mirror Table by Domain" --> P
    G -- "2. the peeked contact's single<br/>Related Company" --> P
    G -- "3. Notion Companies by Website<br/>(live — closes the create race)" --> P
    G -- "4. none, and a name was given" --> H["create Company<br/>(default template)"] --> P
    P["Company page"] --> Q{"Contact?"}
    Q -- "email Table hit" --> R["fill EMPTY fields only<br/>+ union Related Company"]
    Q -- miss --> S["create Contact<br/>(default template,<br/>Lead Source = Zapier Partner Directory)<br/>→ index the address"]
    R --> T
    S --> T
    T["create Deal<br/>(default template ⇒ Status = Lead)<br/>+ page body: a note on any link this<br/>Zap inferred, brief & raw payload"]
    T --> U(["index the request<br/>(Request Id → the three page ids)"])
```

## Trigger

`App227952CLIAPI@1.5.2` / `updated_project_request` — **Project Request Stage Change**, "Triggers when a project request stage changes." A **polling** trigger with **no input fields**, authenticated by connection `02a5085e-1d27-853d-89b7-115a57fc4d32` ("work.flowers"). It delivers the **full record** (not a delta). Its `id` field is the composite `<request id>_<lead_stage_modified_on>`, which is why the swap expected one run per transition — but as deployed (on `@1.5.0`) it fires **only once per request** (at the first poll, stage `Pending`) and **not** on later stage changes, so it does not actually improve on the old `new_project_request` for catching acceptances. See [⚠️ 2026-08-24](#-2026-08-24-the-swap-did-not-fix-acceptance-delivery--acceptances-still-must-be-filed-by-hand). Pinned `@1.5.0 → @1.5.1` on 2026-08-25 (no effect), then **re-pinned `@1.5.1 → @1.5.2` on 2026-08-26** to pick up Zapier's dedup fix (ticket `9NPEKP-739EJ`) — done via `zap.json` + the merge pipeline, not an out-of-band publish. Whether `@1.5.2` actually fires on a stage change is unverified until the next real acceptance; the daily sweep stays on as backstop until then.

The credential belongs on the **trigger**, not in `--connections`: like `zapier-partner-lead-status-to-notion`, the workflow code never calls the partner tool back. Only `notion_wf` is bound.

### Cutover runbook for the trigger swap (executed 2026-08-18 — kept for the next swap)

The [`Publish Zaps` pipeline](../.github/workflows/publish-zaps.yml) reads the trigger from the **deployed version** and carries it forward, so merging this change republishes the new *code* under the **old** trigger. That intermediate state is safe — `new_project_request` only ever delivers Pending payloads, which the stage gate skips — but the swap itself needs one deliberate out-of-band publish (this is the sanctioned exception to the merge-pipeline rule; it bypasses the approval gate, so it is documented here and in the PR):

1. `zapier-sdk --experimental list-workflow-drafts 019fb61c-c04e-7783-90ba-37a70bc3415c` — an open draft 409s a direct publish.
2. `zapier-sdk --experimental publish-workflow-version 019fb61c-c04e-7783-90ba-37a70bc3415c '<source_files json>' --dependencies '<from zap.json>' --zapier-durable-version 0.10.1 --connections '{"notion_wf":{"connectionId":"02b73654-15c8-85c3-b16a-07304d2beb17"}}' --trigger '<the trigger object from zap.json, updated_project_request>'` — kebab-case flags. **`--connections` takes the publish shape `{alias:{connectionId:id}}`, not `zap.json`'s `{alias:id}`** (which the CLI rejects with `connections.notion_wf: expected object, received string` — hit on the 2026-08-25 pin); `scripts/publish-changed-zaps.mjs` does this conversion for you, so this manual form only matters for an out-of-band publish. A convenient way to pass the source verbatim from the file: `"$(jq -Rs '{"workflow.ts": .}' workflow.ts)"`.
3. Verify `get-workflow` shows `triggers[0]` on `updated_project_request` and the Zap is still enabled; sync `current_version_id` in `zap.json` by hand.

Claiming the new trigger banks its first poll as already-seen — the three historic stage events (including Yanolja's acceptance) will **not** replay. That backlog is already settled: Yanolja was filed manually on 2026-08-18; the two Declined requests create nothing by policy.

## What gets written

**Companies** (`21991b07-11ac-80b0-b787-000b3d3995f6`) — created only when the request names a company and no existing record matches:

| Property | From | Notes |
| --- | --- | --- |
| `Company Name` (title) | the request | Required to create at all — a company page titled after a domain, or untitled, is worse than none |
| `Website` (url) | `https://<domain>` | Normalised host, so the mirror Table's `Domain` column stays comparable |
| `Size` (select) | mapped from the request | Only the four existing options; the partner tool spells the top band `1,000+` |
| `Country` (select) | the request, **mapped to alpha-2** | `United States` → `US`. Eight options only; an unmapped country is dropped, never minted |
| `Industry` (select) | the request | **Exact option match only** — `Tech` does not become `Technology`, it becomes nothing |
| `Account Owner Email Override` (email) | the request's **Zapier account email** | **On create only.** Makes the new company immediately registerable via the Notion `Register Lead` button, which feeds [`register-zapier-partner-lead`](../register-zapier-partner-lead/). An existing company's override is left alone — it may have been set deliberately, and the value is on the Deal page either way |
| `Zapier Client Id` (rich_text) | the request's `client_id` | On create, and filled in on an **existing** company **only where empty** (a value already there was stamped by `register-zapier-partner-lead` and wins). Never observed non-empty yet (2026-08-18), but it's the join key [`zapier-partner-lead-status-to-notion`](../zapier-partner-lead-status-to-notion/) resolves companies by, so it's carried the moment SPOT supplies it. The request id itself is deliberately **not** written to the Company — a company can file many requests; it lives on the Deal (raw payload) and in the dedupe Table |

**Contacts** (`21991b07-11ac-81a6-a894-000be4a09a67`) — found by email, else created:

| Property | On create | On an existing contact |
| --- | --- | --- |
| `Name` (title) | request name, else the email's local part | untouched |
| `Primary Email` | the request | untouched |
| `First Name` · `Last Name` · `Job Title` | the request | **only if empty** |
| `Primary Phone` | the request's phone number | **only if empty** |
| `Country` (select) | the request, as a **full name** | **only if empty.** `United States` stays `United States` here — the opposite of Companies |
| `Lead Source` | `Zapier Partner Directory` | **only if empty** — it records how we *first* met someone, so an earlier value is the truer one |
| `Related Company` | the resolved company | **unioned**, never replaced |

There is deliberately **no `First Contacted` write.** An earlier revision wrote the request's `created_on` to a `First Contacted` date property, but that property does not exist on Contacts (the live schema's only "Contacted" field is `Last Contacted`, a read-only formula). It cost the first real create — see [The First Contacted bug](#the-first-contacted-bug-2026-09-14). The request's `created_on` is still preserved on the dedupe Table (`Created On`) and the Deal page body.

`Zapier Partner Directory` was already an option on `Lead Source` before this workflow existed — the flow was manual. Nothing new is minted.

**Deals** (`21a91b07-11ac-808d-9657-000b1390d20b`) — always created, one per request:

| Property | Value |
| --- | --- |
| `Deal Name` (title) | the request's project name, else `<Company> — Zapier Partner Directory request` |
| `Company` · `Contact` (relation, limit 1) | the resolved pages |
| `Description` | the brief (`Comments`), with services needed, tools to connect, budget and timeline appended |
| page body | the brief rendered as markdown, then the **raw payload** in a fenced JSON block |
| `Status` | **`Lead`, from the default template — never written by this workflow** |

### What is deliberately left empty

- **`Status`.** The Deals default template (`21a91b07-11ac-80a9-…`) already sets it to `Lead`, which is exactly right for an unqualified inbound. That is worth stating because it also means the `properties|||Status|||status` key form — unproven anywhere in this repo, and unverifiable here because `create_database_item`'s dynamic property schema would not resolve for this data source over MCP — is never needed. The template also assigns `Owner`.
- **`Type`.** Full Retainer / Project / Support Retainer / Vanta Subscription / Workshop name a *commercial model* chosen while scoping. A brief does not state one — and specifically, `Services needed: Technical support/troubleshooting` is **not** mapped to `Support Retainer`. Asking for troubleshooting help is not agreeing to a retainer, and the difference is a pricing decision.
- **`Value`** and **`Deal Currency`.** A stated budget is a band ("$5k–$10k"), not a number, and `Deal Currency` is a relation to an FX Rates row needing its own lookup. Whatever the request said is in `Description` and on the page body; the number is for whoever scopes it. (The Deals template's own body callout spells out the three-step multi-currency convention — worth not half-doing.)
- **`Expected Close`.** A brief's timeline is a *delivery* timeline, not a close date.
- **`Size` / `Country` / `Industry` when the value doesn't match an option exactly.** Writing an unrecognised option into a Notion select is how you silently mint schema. `Tech` does not become `Technology`; it becomes nothing, and a human sees a blank.

## Idempotency

Zapier Table `01KYV1R8BWAZ697HQ8P1QV80AF` (*SPOT Project Requests*), keyed on the request id → the three page ids it produced. Written **last**, so a row can never claim a request is filed before its Deal exists.

Two things make it necessary rather than belt-and-braces: a durable retries a failed run, and a polling trigger can re-deliver after its trigger is re-claimed. Either would mint a second Contact/Company/Deal for one request. A failed dedupe *read* therefore **rethrows** rather than falling through as "not seen" — treating a lookup failure as absence is precisely how you get the duplicate the step exists to prevent.

**A Table, not a Notion property on Deals.** The repo's usual reason to prefer a Table (free reads) is only half of it here — a `Zapier Project Request Id` property would also have to be *added* to Deals, and would then be addressed through `update_database_item`'s cached schema, which is exactly the staleness that pushed both sibling workflows onto the raw Notion API. The Table needs no schema change and no cache. The request id is still visible to a human: it is on the Deal's page body.

## The create race, and why the Notion query is not redundant

Both mirror Tables this workflow reads (`notion-companies-to-zapier-table`, `contact-emails-to-zapier-table`) are populated *by* Notion webhooks, so a company created seconds ago is not in them yet. Two requests from the same new domain arriving back to back would create that company twice.

Resolution path 3 — querying Notion Companies by `Website` — reads the live data source, so it sees the first create. That is its whole job; it is the last lookup before a create for that reason, not because it is cheap. The same argument is why a newly created contact's address is indexed into the email Table immediately rather than left to `contact-emails-to-zapier-table` to notice.

## Cost

Nothing here uses AI. Zapier Table reads and writes are free; a Notion `runAction` **or** a raw `sdk.fetch` through the connection each cost one task.

| Path | Tasks |
| --- | --- |
| Already filed, or no email | **0** — both answers come from a free Table read |
| Existing contact, company found in the mirror Table | 3–4 (contact read, optional fill, deal create, page body) |
| Everything new | **5** (Companies query, create Company, create Contact, create Deal, page body) |

About 4 acceptances a month reach the main path (Nov 14 – Dec 15 2026: Arkidaadvisory, Cebufirst, GMA Network, TME Systems), so roughly **15–20 tasks a month**. Every other stage event (Pending, Declined, Lost, Secured, Abandoned) returns at the stage gate before any call, for 0.

Until 2026-12-15 a Deal whose company was created, or matched through the contact's Related Company, also got a page comment saying so (1 more task). That note is now the first line of the Deal's page body, which is written anyway.

## What is still unproven

Two things, and both resolve themselves on the first real request.

**1. The payload key spellings.** The field *set* is evidenced (above), but the snake_case keys SPOT uses are inferred, so `extractRequest` reads each field from a candidate list. A miss leaves a property empty rather than writing a wrong value, and the raw payload is preserved three ways — the Deal page body, the request Table's `Payload` column, and the run output — so the true spellings are readable off the first run without opening Notion.

**2. ~~The `properties|||<name>|||<type>` key forms~~ — largely resolved 2026-09-14.** The Well Organised acceptance run exercised the create path for the first time: the **Company create succeeded** (proving `Company Name`/`Website`/`Size`/`Country`/`Industry`/`Account Owner Email Override`/`Zapier Client Id` on Companies), and the **Contact create failed on `First Contacted` only** — which proved the cached schema *is* consulted and the property genuinely does not exist (see [The First Contacted bug](#the-first-contacted-bug-2026-09-14)). `First Contacted` is now removed. Still not directly exercised: `Primary Phone` (the payload carried none) and the Deals create (never reached). Both use key forms already proven by other Zaps in this repo.

An attempt was made to prove those key forms without writing anything, by resolving the action's `dynamic_properties_schema` for each data source. It came back **empty** — which means the Zapier MCP server's own Notion connection cannot see Core CRM Objects, **not** that the keys are wrong. The forms themselves (`title`, `rich_text`, `select`, `email`, `phone_number`, `url`, `checkbox`, `relation`, `date__start`) are all used by other Zaps in this repo; what is unverified is whether the cache lists these *specific properties* for these data sources.

### First-run checklist

When the first request lands, three things are worth two minutes:

1. **Read the run output.** It echoes the raw payload, so every true key spelling is visible at once.
2. **Compare the Deal page's "Raw request payload" block against the mapped properties.** An empty property next to a populated payload key means a candidate spelling missed — fix `extractRequest` and republish.
3. **Confirm no new select option appeared** on Companies `Country` / `Industry` / `Size`, or Contacts `Country`. Nothing should have been minted; that is what the exact-match rules are for.

If you would rather not wait, a smoke test costs one run and writes real records — see [`zap.json`](zap.json) → `first_run` and `still_unproven`. Use a payload that reaches the main path (a request id *and* a real email); a skip-path test proves nothing about the code after the guard, which is how `drive-invoice-to-xero` shipped a bug that killed 100% of its runs. **The Well Organised acceptance (2026-09-14) was the first main-path run** — it created the Company but died at contact-create on the `First Contacted` bug (now fixed), so contact resolution, deal creation and the dedupe row are still unexercised until the re-file. Then delete the Deal and its Table row.

## How it was published

For the record, since the publishing session could not reach the SDK CLI — no stored `zapier-sdk` credentials and no browser to `login` with — everything went through the Zapier MCP connector instead, which the repo sanctions as the fallback. `workflows-doctor`'s compatibility gate could therefore **not** be run; worth running once in a session with CLI access.

Steps taken, in order:

1. `TableCLIAPI` / `create_table` — created *SPOT Project Requests* (`01KYV1R8BWAZ697HQ8P1QV80AF`) with all nine fields. `Created On` is deliberately **Text**, not Date & Time: Tables coerces a bare `YYYY-MM-DD` into the account timezone and stores `T16:00:00Z` on the *previous* day, the trap `register-zapier-partner-lead` had to pin `T00:00:00Z` around.
2. `create_workflow` with `private: false` — repo rule 8, and **visibility cannot be changed afterwards**, so this was the only chance.
3. `publish_workflow_version` with `zapierDurableVersion: "0.10.1"`, `dependencies: {"@zapier/zapier-sdk": "0.91.0", "zod": "4.4.3"}`, `connections: {"notion_wf": …}`, and the trigger **version-pinned to `App227952CLIAPI@1.5.0`**. The pin matters: a bare `App227952CLIAPI` makes the trigger claim fail *silently* — publish returns success and the workflow just stays disabled.
4. Verified: `enabled: true`, `disabled_reason: null`, trigger `status: active` / `error: null`, `list_workflow_runs` empty, and the deployed `source_files["workflow.ts"]` byte-identical to this directory's copy.

To republish after a change, the CLI path in the sibling READMEs applies unchanged; only `--trigger` needs the same version pin.

## Social-profile websites (2026-11-17)

A request's `website` is sometimes a profile page, not the company's own site. Arkidaadvisory (request `0270000000000c400hE`) gave `https://www.linkedin.com/company/arkida-advisory/posts/`. The workflow took `linkedin.com` as the company domain, matched the existing **LinkedIn** Company (`COM-6`) by Website, and linked the new Contact and Deal to it. Repaired by hand the same day: Deal and Contact relinked to Arkida Advisory (`COM-1002`), and the dedupe Table row's `Company Page ID` updated.

`companyWebsiteDomain` now discards a website whose host (or a subdomain of it) is in `NON_COMPANY_HOSTS`: LinkedIn, Facebook, Instagram, X, GitHub, Linktree and similar. The domain then falls back to the requester's email domain, unless that is a consumer mailbox. Add a host to the list when another one turns up.

## Maintainer notes

- **All three CRM data sources now have a default template**, so `template_mode: "default"` applies on every create here and the `no default template` fallback should never fire: Contacts `33b91b07-…`, Companies `21991b07-11ac-807d-…`, Deals `21a91b07-11ac-80a9-…`. (CLAUDE.md's note that only Contacts had one is a 2026-07-25 snapshot; Companies and Deals have since gained theirs.) The fallback is kept regardless — it is what lets a template be added or removed in Notion with no code change.
- **The company domain is dropped for consumer mailboxes.** A `@gmail.com` requester's email host is the mailbox provider's, not their employer's; treating it as a domain would file every Gmail requester under a company called Gmail. The freemail list is copied from `enrich-contact-records`, which asks the same question. Such a request still resolves a company if the requester is already in the CRM (path 2) or named a website.
- **An existing contact is only ever filled in, never overwritten.** Someone curated those fields; a lead form did not. `Related Company` is unioned for the same reason — a person can legitimately sit against more than one company.
- **A skip is a `return`, not a `throw`.** No email, or a request already filed, are permanent conditions; throwing would spin the durable's retry loop to no purpose. The one place that *does* throw is the dedupe read, and the Deal create.
- **No `new Date` anywhere.** The only date this workflow stores — the dedupe Table's `Created On` — comes from the payload's own `created_on`, which is both deterministic and truer than "when this Zap happened to run" — so this workflow needs no clock read at all, and cannot hit the `DeterminismViolation` that cost `drive-invoice-to-xero` 100% of its runs.
- **Ambiguity is never resolved by picking.** Two companies on one domain, or a contact linked to several companies, both fall through rather than choosing.

## Open questions

- **Confirm the cutover actually happened.** From ~2026-08-03 requests should arrive via SPOT. Poll `new_project_request` after that date; if it is still empty while directory requests are still landing as PartnerPage emails, the cutover slipped and the trigger has nothing to claim.
- ~~**What are the request's stages?**~~ **Answered, and the trigger swap acted on it** (2026-08-18): Pending → Accepted/Declined → Expired (24h) → Secured/Lost/Abandoned. `updated_project_request` is now this workflow's own trigger, gated to file at `Accepted` only. Moving an existing Deal's `Status` along later transitions (Secured/Lost) remains deliberately unbuilt — nothing here writes `Status` on an existing Deal, so a human's `Declined` can't be undone.
- **What does the classic Zap do that this does not?** `Add Zapier Directory Leads to Contacts DB` has not been read (see above — classic Zaps are invisible to this repo's tooling). Before turning it off, someone should open it in the Zapier UI and check nothing it does is missing here.
- **Should the ~14 historical PartnerPage requests be backfilled?** They are all still in Gmail under `Zapier Partner Leads`, and the broken Zap means some number of them never reached the CRM. Not attempted: they are stale, and a backfill would need an email parser this workflow does not have now that the intake path is SPOT.

## Verified

Everything below was checked live on 2026-07-31 through the Zapier MCP connector — the SDK CLI could not be used (this container has no stored `zapier-sdk` credentials and no browser for `login`).

| What | How | Result |
| --- | --- | --- |
| The trigger exists and is not hidden | `search_triggers App227952CLIAPI` | `new_project_request` · `is_hidden: false` · app version `1.5.0`, alongside `updated_project_request` and the sibling's `referral_lead_status_change` |
| It takes no configuration | `get_trigger_fields` on the work.flowers connection | `{"type":"object","properties":{}}` |
| **No project requests exist** | the four probes in the table above, with `referral_lead_status_change` as the control | All empty; control returned 247 leads. **This is the blocker** |
| Notion Contacts / Companies / Deals schemas | `notion-fetch` on all three data sources | Property names, types, relation targets, select options and default templates as documented above |
| `Lead Source` already offers `Zapier Partner Directory` | Contacts schema | Present — no new option minted |
| Deals default template sets `Status: Lead` and `Owner` | `notion-fetch` on `21a91b07-11ac-80a9-…` | `"Status": "Lead"`, `Owner` = Dennis. Removes the need to write a `status`-typed property at all |
| Proven `properties\|\|\|…\|\|\|<type>` key forms | grep across every `workflow.ts` in this repo | `title` · `rich_text` · `select` · `multi_select` · `email` · `phone_number` · `url` · `checkbox` · `relation` · `date__start` · `date__end`. **No `status`** — hence the design above |
| Table filter operators | `@zapier/zapier-sdk@0.91.0` README | `exact` and `icontains` both available; `icontains` is what makes the `Domain` link-field lookup work |
| **The field set the directory form collects** | The last PartnerPage delivery of a real request (2026-07-31) | First/Last name · Email · Company name · Website · Phone · Comments · Tools to connect · Country · Time zone · Services needed · Project Budget · Zapier account email. Grounds `extractRequest` in a real field set; only the SPOT key *spellings* remain inferred |
| Contacts vs Companies `Country` vocabularies | Both data-source schemas | Contacts = 64 **full names** (incl. `United States`); Companies = 8 **alpha-2** codes. Hence the explicit name→code map |
| `Add Zapier Directory Leads to Contacts DB` is **not** a Durable | `list_workflows` — all 30 durables on the account enumerated | Absent, so it is a classic Zap. Its contents remain **uninspected**: the alert email is the only evidence, and classic Zaps are not exposed by the SDK CLI or the MCP connector |
| Nothing landed for the 2026-07-31 request | Notion queries across all three data sources | No contact for the requester; newest Deal `2026-07-28`; newest Company `2026-07-30 09:48` |
| Types | `tsc --strict` against durable `0.10.1` + sdk `0.91.0` | Clean |
| **Published account-visible** | `create_workflow` with `private: false`, read back via `get_workflow` | `is_private: false`. Repo rule 8 — and unchangeable after creation |
| **Trigger actually claimed** | `get_workflow` after publishing | `status: "active"`, `error: null`, `enabled: true`, `disabled_reason: null`. The version-pinned `selected_api` is what makes this work |
| **Deployed source matches this repo** | Diffed `get_workflow_version` → `source_files["workflow.ts"]` against the local file | **Byte-identical**, 54,643 bytes, `md5 85df2c45…` (re-verified after the 2026-08-07 publish) |
| No runs after claiming | `list_workflow_runs` | Empty — as expected, nothing can fire it before the cutover |
| Dedupe Table shape | `create_table` response | All nine fields created as specified; `Created On` is Text, `Payload` is Long Text, `Email` is Email |

**Not verified:** everything at run time. See [What is still unproven](#what-is-still-unproven) — the payload key spellings, and whether `create_database_item`'s cached schema lists the specific properties this Zap addresses. Both settle on the first real request, which is why the raw payload is captured three ways.
