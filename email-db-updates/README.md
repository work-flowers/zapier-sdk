# Email DB Updates

> **Retired (2026-12-16).** CRM linking of new Emails pages is now done by the
> `linkEmail` tool of the
> [`email-link-tools`](https://github.com/work-flowers/notion-workers/tree/main/workers/email-link-tools)
> Notion Worker, which Dennis' Email Sync Agent calls as it files each Gmail
> thread. The Zap is disabled and the code is kept for reference. The Notion
> **Emails** automation (*When page added* → *Send to webhook*) that fed it lives
> only in Notion's UI and has to be turned off there.

Durable port of the [`notion-worker-email-db-updates`](https://github.com/work-flowers/notion-worker-email-db-updates) Notion Worker (itself a replacement for a classic Zap + sub-Zap). Enriches newly created pages in the Notion **Emails** data source (`1e491b07-11ac-80ce-8b86-000b29ba4f68`) with metadata parsed from their mail block, resolved **Contacts**, and internal recipients.

## Trigger

Notion DB automation on the **Emails** data source — **When page added** → **Send to webhook** → this workflow's **catch URL** (`zap.json` → `trigger.webhook_url`, `https://hooks.zapier.com/hooks/catch/…`; `WebHookCLIAPI@1.1.1` / `hook_v2`, no auth). Live and cut over (see "Cutover"). The top-level `trigger_url` (`code-substrate-workflows.zapier.com/…`) is Zapier-internal — manual `trigger-workflow` runs and Zap-to-Zap calls only. Payload carries the page under `data.id`; manual runs may pass a bare `{ "pageId": … }`.

## What it does

1. **Polls for the mail block** (up to ~90s; Notion populates it asynchronously after page creation). Mail blocks are **not exposed by the public Notion API** (they come back as `unsupported`), so the page is fetched through Notion MCP via the *MCP Client by Zapier* app — the same route the Worker and the original Zap used. Each fetch is a billed action call, so the loop is one fetch plus up to 8 wait-and-retry rounds. When the API adds mail-block support, switch to `blocks.children` and drop the MCP dependency.
2. **Parses the latest message** in the thread: `From`, `To`, `Cc`, `Subject`, `MessageId`; `Gmail Thread ID` and `Date Received` come from the page's own properties, with mail-header fallback for the date. A block that yields **neither a sender nor a message id throws** (see "Mail-block format").
3. **Resolves addresses**:
   - External addresses → Contact page IDs via the **email → page-id Zapier Table** (`01JYEPSEARXB2Z6BJRCMFGXBC2`; free reads; one row per address, Primary *and* Secondary, kept in sync by [`contact-emails-to-zapier-table`](../contact-emails-to-zapier-table/)). Blocklisted addresses (Zapier Table `01KQY6RB1TJ9X7BAYBRRRKB35S`) and `@work.flowers` ones are dropped first.
   - Unknown addresses are classified with AI by Zapier (individual vs. service account); a Contact page is created for each individual (capped at 10 per run), **with the Contacts default template applied** (repo rule 5) and **with the person's name when the email reveals one** (see below), and its address indexed straight into the Table so back-to-back emails from the same new sender can't race the sync durable into a duplicate contact.
   - Internal addresses → Notion workspace user IDs via **[Table] Internal User IDs** (`01JM3J9SG5X6S8GBSSC8AS28AT`; free reads; `Email` → `Notion User ID`), the same Table [`internal-user-ids-to-table-and-notion`](../internal-user-ids-to-table-and-notion/) and [`gws-new-user-provisioning`](../gws-new-user-provisioning/) maintain. This Zap only reads it. A row with no `Notion User ID` (e.g. `agent@`) is a known address that isn't a Notion user. Notion's `users.list` (a paid call) runs only for an `@work.flowers` address with **no row at all**, so an alias that appears on email often (e.g. `billing@`) should get an Email-only row to stop it costing a task each time; the run log names the address. A Table row for someone who has since left Notion still maps to their old user id, which `users.list` would have dropped.
4. **Patches the page** (one PATCH, which also carries step 5's relations when no contact was created this run): `From` (email), `To` / `Cc` (multi-select), `Gmail Message ID`, `Gmail Thread ID` (falls back to the message ID), `Date Received` (only if Notion didn't already set it), `Contacts` (**merged** with any relations Notion set natively — never overwritten), `Internal Recipients` and `Comment Access` (people; Comment Access is deliberately overwritten, same as the Worker and Zap).
5. **Inherits `Companies` and `Deals` from the linked contacts** — read *before* the step-4 PATCH and sent in it, unless the run created a contact (then it waits, see below, and writes separately). The email's current `Companies`/`Deals` come from the mail-block fetch in step 1 rather than a re-read of the page, so a hand edit made in the minute between page creation and the write is not seen (it is still never dropped by a later run, since every write merges). Each contact's `Related Company` relations, plus their **open** `Deals`, are merged onto the email (existing links are never dropped). **Since 2026-12-16 a contact's relations come from the free [Mirror] Contact Relations Table** (`01M9YK5J7ARTN1HHXAKAKQAWJ0`), kept current by [`notion-contact-relations-to-zapier-table`](../notion-contact-relations-to-zapier-table/) from native Contacts triggers, which also fire when the relation is edited from the Company or Deal side (verified 2026-12-16). A contact with no row yet is read from Notion once (1 task) and its row written, so the next email reads it free; the Table was not bulk-backfilled. Each candidate deal is still read for its `Status`. A deal counts as open unless its `Status` is `Closed Won` / `Closed Lost` / `Declined` — the closed set is enumerated so a future open-pipeline status is included automatically, and a deal whose status can't be read is linked (with a log line) rather than silently dropped. This replaces the native "set Companies when a contact is linked" Emails DB automation, which **does not fire on API-driven property updates** (the same finding recorded in the meeting-note worker).

   **A contact created this run is not read back** (since 2026-12-11). It has no Deals yet, and its `Related Company` is set seconds later by the [`link-contact-to-company`](https://github.com/work-flowers/notion-workers/tree/main/workers/link-contact-to-company) Notion Worker (not `enrich-contact-records`, as this README used to say), whose rule is deterministic: skip a personal-provider domain, otherwise link the Company whose Website contains the email's domain, creating one if none does. `companyForNewContact` applies the same rule to the free Company IDs Table (`01JM8PH8YM93A482M8BFZ6WKW6`, mirrored by [`notion-companies-to-zapier-table`](../notion-companies-to-zapier-table/)): a personal address adds nothing, and exactly one matching company is added to the email in the main PATCH. Only when no company matches (the Worker is about to create one) or several do (the Worker takes whichever Notion returns first) does the run fall back for that contact: write now, wait 120s (the Worker links it, then the mirror Zap copies the link into the Table ~20-45s later), look it up in the mirror (free), and patch `Companies` again if that added anything. `PERSONAL_DOMAIN_TOKENS` is a copy of the Worker's list; change both together.

```mermaid
flowchart TD
    A["Webhook: Emails DB automation<br/>(page added)"] --> B{"Poll via Notion MCP:<br/>mail block present?<br/>(≤9 fetches, 10s apart)"}
    B -- "never appears" --> S(["Skip (clean no-op)"])
    B -- yes --> C["Parse latest message:<br/>From / To / Cc / MessageId;<br/>Thread ID + Date from properties"]
    C -- "no From and no MessageId" --> X(["Throw (red run):<br/>mail-block format changed"])
    C --> D{"[Table] Internal User IDs:<br/>every @work.flowers<br/>address has a row?"}
    D -- "no: users.list<br/>(1 task)" --> K
    C --> E["External addresses:<br/>drop blocklisted + internal"]
    E --> F{"Email → page-id<br/>Table lookup"}
    F -- known --> G["Existing Contact page IDs"]
    F -- unknown --> H["AI classify (standard/auto):<br/>individual vs. service"]
    H -- individual --> N{"Name for this address?"}
    N -- "header display name" --> I
    N -- "else AI name,<br/>confidence high" --> I
    N -- "else none" --> I["Create Contact<br/>(default template, + Name /<br/>First / Last if known) +<br/>index row in Table"]
    H -- service --> J(["Drop"])
    D -- yes --> K
    G --> K
    I --> K{"New contact<br/>created this run?"}
    K -- yes --> Q["Predict each new contact's Company<br/>from the Company IDs Table (free):<br/>personal domain → none;<br/>one Website match → that company"]
    K -- no --> R
    Q --> R["EXISTING contacts' relations from the<br/>Contact Relations mirror (free; a contact<br/>with no row is read once and its row written)<br/>+ read candidate deals: Related Company →<br/>Companies, open Deals → Deals (merged with<br/>the page's current relations and<br/>predicted companies)"]
    R --> P1["ONE patch: From/To/Cc, IDs, Date,<br/>Contacts (merged), Internal Recipients,<br/>Comment Access, Companies, Deals"]
    P1 --> U{"Any new contact's company<br/>unpredictable? (no match<br/>or several)"}
    U -- no --> Z(["Done"])
    U -- yes --> W["Wait 120s<br/>(link-contact-to-company Worker,<br/>then the mirror Zap)"]
    W --> M["Look those contacts up in the<br/>mirror (free), patch Companies if new"]
```

## Mail-block format

Notion renders the mail block as enhanced markdown: messages latest-first, separated by `---`, each a run of `Header: value` lines joined by line-break tags. **Notion changed those tags from `<br>` to `<br />` between 2026-10-20 00:33 and 2026-10-21 07:51 UTC**, and the block also began opening with a leading `---`. The parser matched only `<br>`, so the leading `<br /><br />` was taken as the "latest message" and every field came back empty. Each run then *finished* with nothing patched and no alert. Two emails were hit before it was noticed (the Palmera NDA thread and a Scheduled newsletter).

`parseMailMetadata` now normalises any `<br>`, `<br/>` or `<br />` to `<br>` once, before splitting, so the separator split, `extractField` and the context unescape all see one form. Verified on five real blocks pulled from run journals: the three `<br>`-era ones (16, 19 and 20 Oct) parse byte-identically to the old code, and both `<br />` ones now resolve their From/To/Cc, MessageId and display names.

**Header lines are un-escaped before any address is read (2026-11-23).** The block escapes markdown characters inside addresses too, so an underscore arrives as `faizal\_kamal@ntuc.org.sg`. The address regex's `\w` doesn't match a backslash, so it read `_kamal@ntuc.org.sg`, missed the email Table, and created a duplicate contact titled `\_kamal@ntuc.org.sg` on the 19 Nov "Catching up, and a couple of questions" email (cleaned up by hand). `unescapeMarkdown` now strips the escapes from the From/To/Cc lines and the AI context before parsing. Checked against that email's real block: To resolves to `faizal_kamal@ntuc.org.sg`.

**A mail block that parses to no `From` and no `MessageId` now throws** instead of finishing. That is the shape of the next format change, and a red run with a Zapier alert is how it should surface (the repo's unrecognized-payload rule), not a green no-op.

## Naming a new contact

A contact created here used to carry `Primary Email` and nothing else. That is
not just cosmetic: it silently halved the contact's enrichment.
[`enrich-contact-records`](../enrich-contact-records/) runs Apollo first and
falls back to NinjaPear, but a NinjaPear lookup only ever resolves on
`employer_website` **+ a name**, so its viability gate
(`Boolean(contact.domain && (firstName || lastName))`) skips the call outright
for a nameless contact — logging `skipped — no name to pair with the company
domain`. A nameless contact therefore has one enrichment source, not two, and
when Apollo misses (free-tier 401, no credits, no usable match) it stays bare
until a human types a name in. Meanwhile the name was usually sitting in the
email all along. Two paths now harvest it, strongest evidence first:

1. **The mail-block header display name** (`parseDisplayNames`, deterministic,
   free). The block renders headers as
   `To: Dennis Chiuten \<dennis@work.flowers\>, Amandeep Gill \<amandeep@oboxhr.com\>`
   — Notion's enhanced markdown **escapes the angle brackets**, hence the
   optional backslashes in `ADDRESS_WITH_NAME_REGEX`. Address extraction is
   untouched: `extractEmails` remains the sole authority on which addresses are
   present, so a parse miss here costs a name and never a recipient.
2. **The AI classifier's name field**, used only for an address the header left
   unnamed. A Gmail plus-reply chip is the motivating case: it puts the name in
   the *body* (`@Amandeep Gill has outlined the requirements`) and can leave the
   header bare. This rides the `classify-new-emails` call that already runs — an
   extra `Email Context` input field and two extra output fields, **no extra
   step and no extra task**.

**When neither path finds a name, the title is the email address** (since
2026-10-20). Left empty, the Contacts template's own title, "New Contact",
showed through, and `enrich-contact-records` took that for the person's name:
on 2026-09-28 it asked BetterContact for *New Contact* at du.edu and wrote back
a guessed `new.contact@du.edu`. An address title is the convention enrichment
already reads as "no name", and it shows the contact as its address in views.

Only `high`-confidence AI names are written. A **wrong** name is worse than no
name, because it is exactly what the enrichment sources match on: it converts a
clean miss into a confident match on the wrong person. So a name merely inferred
from the shape of the mailbox (`john.smith@` → "John Smith") is required to come
back `low` and is discarded. `isUsableName` applies the same scepticism to
header names, rejecting a name that echoes its own mailbox (`support
\<support@…\>`, `jsmith \<jsmith@…\>`) — which also rejects a genuine one-word
name equal to its mailbox (`Aman \<aman@…\>`), a trade worth making since a lone
first name is weak enrichment input anyway.

The full name always goes in the `Name` title, so a bad First/Last split still
leaves the page correct to a human reader. Properties passed on create override
the template's defaults, so the name lands on a properly templated page.

## Differences from the Worker, on purpose

- **Contact lookup uses the email → page-id Zapier Table** instead of querying the Contacts data source directly (Primary + Secondary). The Worker had moved *off* the Table because free Table reads don't apply outside Zapier; inside a Durable they do, so this moves back — the same resolution path the Luma guest workflows use.
- **New Contact pages apply the Contacts default template** (blue user-circle icon; repo rule 5). The Worker created bare pages.
- **New contacts are indexed into the Table immediately** rather than waiting on the `contact-emails-to-zapier-table` sync (whose upsert treats the pre-written row as a no-op).
- **The classifier runs on AI by Zapier `standard/auto`** (repo convention) instead of `openai/gpt-5-mini` via the AI action's provider passthrough.
- **`Companies` / `Deals` inheritance is new** — neither the Worker nor the original Zap did it; a native Emails DB automation used to set `Companies`, but it never fires on these API-driven updates, so the linking moved into the workflow.
- **New contacts are named from the email** (see "Naming a new contact"). The Worker, the original Zap and this workflow's first five versions all created `Primary Email`-only pages.

Carried over from the Worker (differences from the original Zap): the `Contacts` relation is merged, not replaced; the audit table is dropped (run history replaces it); internal user IDs came from `users.list`, not the "Internal User IDs" Zapier table. Since 2026-12-07 they come from that Table again (`users.list` only for an address with no row) to save a task per email.

## AI model

`standard/auto` on built-in credentials (`authentication_id: "0"`). Classification of email addresses is exactly the workload Standard is recommended for, and adding the name pass did not change that — see the name cases below, which Standard gets right including the one that matters most (refusing to promote a mailbox-shaped guess to `high`). Verified offline via a `run-action` harness with the deployed prompt + output fields; verdicts were identical across two consecutive runs, and the `boolean` output-field type round-trips correctly with `isOutputArray`.

**Classification** (unchanged by the name pass — re-run after it was added, 10/10 identical):

| Address | Verdict | Correct? |
| --- | --- | --- |
| `jane.doe@acme.com` | individual | ✅ |
| `noreply@stripe.com` | service | ✅ |
| `billing@vendor.io` | service | ✅ |
| `tomas92@gmail.com` | individual | ✅ |
| `support@notion.so` | service | ✅ |
| `k.tanaka@knoxxfoods.com` | individual | ✅ |
| `newsletter@substack.com` | service | ✅ |
| `d.smith+invoices@contractor.co` | individual | ✅ |
| `alerts@github.com` | service | ✅ |
| `mchen@terrascope.com` | individual | ✅ |

**Naming** (added 2026-07-31). The `Email Context` input is the latest message, line-break-unescaped and capped at 4000 chars:

| Case | Address | Name / confidence | Correct? |
| --- | --- | --- | --- |
| Real "India visit" message; header names him | `amandeep@oboxhr.com` | `Amandeep Gill` / high | ✅ |
| Same message, header stripped to bare addresses — name only in the body as a Gmail chip mention | `amandeep@oboxhr.com` | `Amandeep Gill` / high | ✅ (the case path 2 exists for) |
| Name derivable only from the mailbox shape, body never names anyone | `john.smith@acme.com` | `John Smith` / **low** → discarded | ✅ (the guard that matters) |
| Service address on a message that names a colleague | `billing@vendor.io` | empty / low, classified service | ✅ |
| …the colleague, introduced by name in the body | `priya.raman@vendor.io` | `Priya Raman` / high | ✅ |
| 10 addresses absent from the supplied context | (the table above) | all empty / low | ✅ (no invented names) |

Prompt source of truth: [`contact-classifier-prompt.md`](contact-classifier-prompt.md) (repo rule 6; `node scripts/check-prompts.mjs` verifies the embedded copy).

Header parsing is covered separately by 16 offline cases run against the real mail block — escaped and unescaped brackets, quoted `"Last, First"` names, bare addresses, mailbox-echo rejection, non-Latin names, hyphen/apostrophe names — with `extractEmails` output asserted byte-identical throughout.

## Task cost

Billing per the repo's task rules: each Notion `sdk.fetch`, MCP fetch, contact create and AI call is 1 task; Zapier Table reads and writes are free.

| Call | Tasks | When |
| --- | --- | --- |
| Notion MCP fetch of the mail block | 1 (up to 9) | every email; more only while Notion is still filling the block in |
| `users.list` | 1 per 100 users | only when an `@work.flowers` address has no row in [Table] Internal User IDs |
| AI classifier (`standard/auto`) | 1 | only when an external address is unknown |
| Contact create | 1 each | per new individual (max 10) |
| Contact reads | 1 each | only for a linked contact with no row in the Contact Relations mirror (its first email since 2026-12-16); the row is then written, free |
| Deal reads | 1 each | per candidate deal not already on the email |
| Email page PATCH | 1, or 2 | 2 only when a new contact's company couldn't be predicted |

A typical email from one known contact with no open deal now costs **3** (fetch, contact read, PATCH), down from 6. Before 2026-12-07 every email also paid a `users.list` call and a re-read of the email page, and a run that added Companies/Deals paid a second PATCH. BigQuery's run estimate put the Zap at ~7 tasks per email over Dec 2 to 7, about 3 emails a weekday, so the change saves ~2 to 3 tasks per email. A skipped run (no page id, no mail block) costs only its MCP fetches.

**2026-12-16: contact reads moved to a free Table mirror.** Dec 11-16 the Zap ran 18 times for ~66 estimated tasks (~3.7 per email, ~110 emails and ~400 tasks a month), and the typical run was the MCP fetch, one contact read and the PATCH, where the contact read often added nothing (a personal-address contact with no company or deal). With the mirror a repeat contact costs nothing to look up, so that email drops from 3 to **2** tasks. Estimated saving ~80-110 tasks a month once most active contacts have a row; until then each contact's first email still pays its one read, which is what it cost before. The mirror Zap itself costs 0 tasks per edit (Notion trigger item and Table writes only).

An email that creates contacts cost ~7-9 before 2026-12-11 (9 of the 20 runs Dec 1-11 did): fetch, AI, one create per contact, PATCH, then after the 90s wait a read of **every** linked contact and a second PATCH. Now the new contacts are not read and the second PATCH is gone whenever their companies are predictable, which saves 1 task plus 1 per new contact, ~2-3 a run. At ~25 such runs a month that is ~50-70 tasks/month, about a fifth of this Zap's ~300.

## Connections

| Alias | App key | Connection | Connection id |
| --- | --- | --- | --- |
| `notion_wf` | `NotionCLIAPI` | `work.flowers \| Dennis` | `02b73654-15c8-85c3-b16a-07304d2beb17` |
| `notion_mcp` | `App222157CLIAPI` (MCP Client by Zapier) | `Notion MCP (1.2.0)` | `025ea818-da55-8691-b4d0-5647c50a0e59` |

Connectionless: `AICLIAPI` (built-in credentials), Zapier Tables (email → page-id `01JYEPSEARXB2Z6BJRCMFGXBC2`, blocklist `01KQY6RB1TJ9X7BAYBRRRKB35S`, Internal User IDs `01JM3J9SG5X6S8GBSSC8AS28AT`, Company IDs `01JM8PH8YM93A482M8BFZ6WKW6`).

## Test

```bash
SOURCE_FILES="$(jq -n --rawfile workflow workflow.ts '{"workflow.ts": $workflow}')"
zapier-sdk --experimental run-durable "$SOURCE_FILES" \
  --dependencies '{"@zapier/zapier-sdk":"0.91.0","zod":"4.4.3"}' \
  --zapier-durable-version '0.10.1' \
  --connections '{"notion_wf":{"connectionId":"02b73654-15c8-85c3-b16a-07304d2beb17"},"notion_mcp":{"connectionId":"025ea818-da55-8691-b4d0-5647c50a0e59"}}' \
  --input '{"pageId":"<real-email-page-id>"}' \
  --private
```

This writes to the real Emails page (and possibly creates real Contacts) — use a recent genuine Email page and verify the patch by hand.

## Deploy

```bash
SOURCE_FILES="$(jq -n --rawfile workflow workflow.ts '{"workflow.ts": $workflow}')"
zapier-sdk --experimental create-workflow "email-db-updates" \
  --description "Notion Emails page added -> parse mail block, resolve Contacts + internal recipients, patch the page." --private --json
# capture the workflow id, then:
zapier-sdk --experimental publish-workflow-version <workflow-id> "$SOURCE_FILES" \
  --dependencies '{"@zapier/zapier-sdk":"0.91.0","zod":"4.4.3"}' \
  --zapier-durable-version '0.10.1' \
  --connections '{"notion_wf":{"connectionId":"02b73654-15c8-85c3-b16a-07304d2beb17"},"notion_mcp":{"connectionId":"025ea818-da55-8691-b4d0-5647c50a0e59"}}' \
  --trigger '{"selected_api":"WebHookCLIAPI@1.1.1","action":"hook_v2","authentication_id":null,"params":{}}' \
  --enabled --json
```

## Cutover — done

The Notion **Emails** automation posts here now: runs from 2026-07-28 onward
carry `source.type: "automation"` with `automation_id`
`3a091b07-11ac-80d8-8e18-004dbf133f9c`, delivered to this workflow's catch URL
`https://hooks.zapier.com/hooks/catch/20495893/diRTHE6K9IbpbqZW/`
(`zap.json` → `trigger.webhook_url` — not the internal `trigger_url`). Confirm
any time with `zapier-sdk --experimental list-workflow-runs <workflow-id>`.

Remaining: decommission the `notion-worker-email-db-updates` Worker, which was
kept deployed as rollback (`ntn workers` — remove the webhook registration or
the Worker itself).

## References

- [`notion-worker-email-db-updates`](https://github.com/work-flowers/notion-worker-email-db-updates) — the Worker this replaces; its `exported-zap-*.json` files hold the original classic Zap + sub-Zap.
- [`contact-emails-to-zapier-table`](../contact-emails-to-zapier-table/) — owns the email → page-id Table this workflow resolves contacts through.
