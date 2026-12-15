# xero-contact-from-notion-deal

Creates a company's contact in Xero from the Notion CRM, so a deal that is about to be invoiced has somewhere to be invoiced to.

**Status:** enabled on Zapier. Replaces the classic Zap **Create Xero Contact from Notion** (cutover 2026-08-02). Since 2026-12-15 it creates contacts only for deals that have reached **In signing** or **Closed Won**, through native Notion Deals triggers; the Companies `Create Xero Contact` button stays as the manual override.

## What it does

A deal that reaches In signing or Closed Won (or the `Create Xero Contact` button on a Company) starts a run. The workflow resolves the Company/Deal pair, skips if the company is already in Xero, and otherwise creates the company's Xero contact with the right person on it and writes the new id back to the Company.

Who ends up on the contact:

| Company's `Primary Billing Contact` | Deal's `Contact` | Xero contact |
| --- | --- | --- |
| set | set, different person | billing contact is the primary person; deal contact rides along as Xero's secondary "contact person", included in emails |
| set | set, **same person** | that person, once, as the primary — no secondary |
| set | empty | billing contact as the primary — no secondary |
| empty | set | deal contact as the primary — no secondary |
| empty | empty | nothing created (`no-usable-contact`) |

The Xero contact is named after the company and carries the company's Notion `ID` (e.g. `COM-766`) as its Account Number.

## Workflow

```mermaid
flowchart TD
    A1["Native trigger: Deal Status or Company changed"] --> D0
    A2["Native trigger: new Deal"] --> D0
    A3["Catch hook: Companies button,<br/>or a hand replay"] --> R{"Sent by the retired<br/>Companies automation?"}
    R -- yes --> R1(["Skip — free"])
    R -- no --> B{"Payload page complete?"}
    B -- "no (replay, missing or truncated property)" --> B2["Read the page from Notion"] --> C
    B -- yes --> C{"Company or Deal?"}
    C -- Deal --> D0{"Status In signing<br/>or Closed Won?"}
    D0 -- no --> S0(["Skip — free"])
    D0 -- yes --> D1{"[Table] Company IDs (free)<br/>already has a Xero Contact ID?"}
    D1 -- yes --> G
    D1 -- no --> D["Read its Company"]
    C -- Company --> E["Xero Contact ID from<br/>[Table] Company IDs (free)<br/>no row: read the company"]
    D --> F
    E --> F{"Company already has<br/>a Xero Contact ID?"}
    F -- yes --> G(["Skip — already in Xero"])
    F -- no --> H{"A deal to work from?"}
    H -- no --> I(["Skip — company has no deals"])
    H -- yes --> J["Read Primary Billing Contact<br/>and the deal's Contact"]
    J --> K{"Who is known?"}
    K -- "neither" --> L(["Skip — no usable contact"])
    K -- "both, different" --> M["Primary = billing contact<br/>Contact person = deal contact"]
    K -- "one, or both the same" --> N["Primary = that person<br/>No contact person"]
    M --> O["Xero: Create/Update Contact<br/>name = Company Name, acct no = COM-nnn"]
    N --> O
    O --> P["Write the Xero Contact ID back<br/>onto the Notion company"]
    P --> Q(["Return the created contact"])
```

## Triggers

Three deployments of the same source (see `zap.json` → `deployments`):

| Deployment | Trigger | What sends it |
| --- | --- | --- |
| `poll-updated` | Notion *Updated Properties in Data Source Item* on Deals, watching `Status` and `Company` | Any status or company change on a deal. Only In signing and Closed Won go further; the rest skip free. |
| `poll-new` | Notion *New Data Source Item* on Deals | A deal created already at In signing or Closed Won, which the updated-properties trigger does not see. |
| `catch-hook` | Webhooks by Zapier Catch Hook, `https://hooks.zapier.com/hooks/catch/20495893/igoRSxsAwMIxDwO6/` | The `Create Xero Contact` **button** on Companies (not stage-gated: it is the manual override), and hand replays. |

The native triggers are instant (Notion webhooks) and free. Their items carry the deal's properties flattened (`Status: "Closed Won"`, `Company: ["<id>"]`), which the workflow reads as well as the REST shape.

**The retired Companies automation.** Until 2026-12-15 every run came from a Companies **database automation** (`automation_id` `31491b07-11ac-804f-926b-004d7c14bf93`), not the button as this README used to say. It fired whenever a company gained a deal, so every new lead (for example a SPOT request creating a company and its deal) got a Xero contact. Its payloads now return `skipped: "retired-companies-automation"` before any paid call, and it should be turned off in Notion.

`previewOnly: true` in the payload resolves the whole chain and returns the exact Xero inputs it *would* send, without writing anything. Use it for testing — see the maintainer notes.

**An empty payload is treated as a ping, not an event.** A catch URL is public: opening it in a browser, curling it, or hitting "test" while wiring up the Notion side delivers `{"querystring":{}}`. Those return `skipped: "empty-payload"` rather than failing. A payload that *does* carry content but no page id still throws — that is a real event we failed to understand, and it should be loud.

## Working from the payload (since 2026-12-10)

Until 2026-12-10 every run re-read the trigger page from Notion before doing anything, which cost 1 task even when the answer was "already in Xero". Now:

- **The payload page is used as is** when it is the page whose id we extracted, its parent is Companies or Deals, every property this workflow reads for that page type is present, and no relation it uses is truncated (`has_more`). Otherwise, and for a hand replay (`{ "pageId": … }` or a bare id), it reads the page as before. The run output's `triggerSource` says which (`payload` or `notion`).
- **`Xero Contact ID` is never in the button payload.** The Companies database gives it property-level permissions, and Notion automation and button webhooks leave such properties out (found on `notion-companies-to-zapier-table`, PR #385). So on the Company path the guard reads it from `[Table] Company IDs` (free), which [`notion-companies-to-zapier-table`](../notion-companies-to-zapier-table/) mirrors from Notion through a native Notion trigger. If the Table has no row for the company, it reads the company page instead (1 task). On the Deal path the company page is read anyway, so the guard reads Notion directly.
- **Staleness is accepted.** A payload is a snapshot from the moment of the click, and the Table trails Notion by about a minute. The one case that matters is pressing the button twice within that minute on a company that has just been created in Xero: the second run repeats Xero's name-matched upsert with the same people and writes the same id back, which changes nothing.

## Cost

The native triggers fire on every deal Status or Company change (a few dozen a month), but every stage other than In signing and Closed Won skips in code before any paid call, and so does a company the free Table already links to Xero. Contacts are now created only for deals that reach signing, a handful a month, where until 2026-12-15 one was created for every new lead.

| Path | Tasks |
| --- | --- |
| Deal at any other stage, deal without a Company | 0 |
| Deal at In signing / Closed Won, company already in Xero (Table has the id) | 0 |
| Deal at In signing / Closed Won, new Xero contact | 4 to 5: company page, 1 to 2 contact pages, Xero create, Notion write-back |
| Deal the Table doesn't know, company page already has an id | 1 (company page) |
| Button, company already in Xero (Table has the id) | 0 |
| Button, new Xero contact | 3 to 5: deal page, 0 to 2 contact pages, Xero create, Notion write-back |
| Retired Companies automation, empty ping, trashed page | 0 |

The saving is on premature contacts: the 12 automation runs from 2026-10-16 to 2026-12-15 were mostly new leads, each costing 3 to 5 tasks.

## Verified cases

All against live CRM records, 2026-08-02. The first three are dry runs (`previewOnly`, Notion reads only); the last two are real.

| Case | Trigger page | Mode | Result |
| --- | --- | --- | --- |
| GGV — Technical Advisory Retainer | Deal | preview | `billing-primary-with-deal-contact-person` — Jeffrey Paine (billing) primary, Angela Toy as contact person |
| GastroGig — Notion Implementation | Deal | preview | `single-person` — Deal → Company resolved; Jasmine Cheah primary, acct `COM-766` |
| Knoxx Business Group | Company (button) | preview | `single-person` — billing contact **is** the deal contact, so it collapses to one person |
| GastroGig — Notion Implementation | Deal | **live**, via the deployed catch hook | Xero contact `a0d4f085-8e7b-4834-9f1a-c5c8cf1b5747` created; `writeBack: "written"` and the id verified back on the Notion company |
| GastroGig, fired a second time | Deal | **live** | `skipped: "already-in-xero"` — returns before the Xero call. This is the repeat the classic Zap could not stop, and it is the whole point of the write-back |
| `{"querystring":{}}` — the real payload that failed during cutover | — | replay | `skipped: "empty-payload"`, no longer a failed run |
| `{"data":{"properties":{...}}}` with no id | — | replay | still fails loudly, as a malformed real event should |

The stage gate (2026-12-15) was checked offline with a mocked SDK, using the flattened shape of a real native Deals item: Lead, Proposal and Closed Lost skip with no calls; In signing with the Table holding an id skips with no paid call; In signing with an empty Table row creates (4 paid calls); Closed Won with no Table row reads the company once and skips on its id; a deal without a Company skips free; an item missing `Status` reads the deal page once; a payload from the retired Companies automation skips with no calls; a `{ pageId }` replay of a Closed Won deal creates; `previewOnly` walks past the Table guard; an empty ping skips and content without an id throws.

Payload handling (2026-12-10) was checked offline with a mocked SDK, using the real 2026-12-03 GMA Network button payload's shape: Table says already in Xero (0 paid calls); Table row empty (creates, 4 paid calls); no Table row (reads the company, then skips or creates); `previewOnly`; a payload missing a property or with a truncated relation (reads the page); a Deal payload (reads only the company); a `{ pageId }` replay (reads the page); a trashed page, an empty ping and content with no id (skip, skip, throw).

## What changed from the classic Zap

Three deliberate differences; everything else is a straight port.

- **The branch had a hole.** Its Path A required billing ≠ deal contact and Path C required *no* billing contact, and there was no Path B. So "billing contact **is** the deal contact" and "billing contact but no deal contact" matched no path and the Zap silently did nothing. Both now produce a single-person contact. This is not hypothetical: Knoxx hits the first case (see the table above).
- **The dedupe guard now has teeth.** The classic Zap stopped when `[Table] Company IDs` held a `Xero Contact ID` — but nothing wrote that property, so it almost never fired, and Xero's Create/Update Contact matches on **name**, meaning a repeat trigger quietly *overwrote* the live contact's people. The durable writes the new id back onto the Notion company after creating, which [`notion-companies-to-zapier-table`](../notion-companies-to-zapier-table/) then mirrors into the Table for free.
- **The guard reads Notion, not the Table.** The company page is already in hand, the Table is fed from that same property, and the Table read would only ever be staler. One less lookup. *(Changed 2026-12-10 for the button path: the company page is no longer re-read, and its payload lacks the property, so the guard reads the Table there. See "Working from the payload".)*

Two smaller ones: the empty `address__type_of: "Postal Address"` is dropped (no address data was ever sent with it), and the `contact_person__first_name: "na"` placeholder is gone — when there is no second person the contact-person fields are simply omitted.

## The reverse direction: [`xero-contact-to-notion-company`](../xero-contact-to-notion-company/)

This durable covers **Notion → Xero**. There is a genuine **Xero → Notion** case it structurally
cannot cover, and a *classic* Zap owns it:

> A contact gets created in Xero by other means — typically a transaction arrives from a new vendor
> and Dennis makes the contact by hand. If a Company record for that vendor already exists in Notion,
> he pastes its **Notion Company ID into the Xero contact's Account Number**, and the classic Zap
> links the two.

Nothing on the Notion side changes in that flow, so no webhook fires and this durable never runs.
That case is real and needed — it is **not** redundant with this workflow.

> ### ✅ Migrated to a durable on 2026-08-07
>
> It now lives in [`xero-contact-to-notion-company`](../xero-contact-to-notion-company/), which is
> schedule-driven (~24 Xero calls/day) and writes to **Notion** rather than the Table, fixing both
> faults described below. **Both classic Zaps should now be turned off in the Zapier UI** — while
> enabled they keep writing `f15` directly and keep costing ~192 Xero calls/day.
>
> The rest of this section is kept as the record of what was wrong and why, since the reasoning is
> what makes the durable's shape make sense.

### ⚠️ There were TWO of them, and both wrote to the wrong place

As of 2026-08-07 the account held two classic Zaps doing this, *functionally identical*:
**"Add Xero Contact ID to Company IDs Table"** and **"Associate Xero Contact with Notion Company"**.
Same trigger (`XeroCLIAPI@2.21.0` / `updated_contact`), same connection, same organization, same
filter, same table, same lookup and write fields. The only differences were the titles, the per-Zap
step ids inside their `gives[…]` references, a `stepTitle` on one filter, and
`_zap_search_success_on_miss` being the string `"False"` in one and boolean `false` in the other.
**One is pure duplication** — at 1-minute polling the pair cost ~2,880 Xero API calls/day between
them and were the largest single contributor to the 2026-08-06 quota exhaustion. Both were moved to
15-minute polling (~192/day); one should be deleted outright.

**And the survivor wrote the ContactID into `[Table] Company IDs` (`f15`) rather than onto the Notion
company page.** That is the wrong target, for two reasons:

1. **The link was temporary.** [`notion-companies-to-zapier-table`](../notion-companies-to-zapier-table/)
   is a *true mirror* — its own source comment says *"empty in Notion clears the table value"* — and
   `Xero Contact ID` is in its mirrored set. So with the Notion property still empty, the next edit
   of that company in Notion wiped `f15` straight back out.
2. **This durable's dedupe guard stayed blind.** The guard reads `Xero Contact ID` off the *Notion
   page*. With that property empty, a later Companies-button or Deals-stage trigger would re-run the
   upsert — and Xero matches on **name**, so it would silently overwrite the hand-made vendor
   contact's people. Exactly the failure the guard exists to prevent.

### The corrected classic Zap

Steps 1–3 are unchanged. Step 3 does double duty and every part still matters: `f11 exact = Account
Number` proves the company really is one we hold in Notion, `f15 isnull` stops a re-fire once linked,
and its output supplies **`f14` (Notion Page ID)** — the page UUID, which the trigger alone cannot
give, because `AccountNumber` carries Notion's `ID` property (a `unique_id` like `COMP-42`), not a
UUID. Keep **Success on miss = No** so an unrecognised Account Number simply halts.

Replace **step 4** (`TableCLIAPI` / `update_record`) with:

| Field | Value |
| --- | --- |
| App / action | **Notion → Update Data Source Item** (`update_database_item`) |
| Connection | `work.flowers \| Dennis <dennis@work.flowers>` (`02b73654-15c8-85c3-b16a-07304d2beb17`) — **never** the Knoxx connection, which cannot see work.flowers databases |
| Data source | **Companies** |
| Item / Page ID | step 3 → **`Notion Page ID`** (`f14`) |
| Property `Xero Contact ID` | step 1 → **`ContactID`** |

Writing to Notion instead of the Table fixes both faults at once and needs no new plumbing: Notion
stays the single source of truth, the mirror carries the value into `f15` for free, and this
durable's guard finally has something to read. It is also **self-limiting** — once the mirror
populates `f15`, step 3's `f15 isnull` gate goes false and the Zap stops firing for that contact.

> Classic Zaps are exposed by neither the SDK CLI nor the MCP connector, so none of this is
> machine-verifiable from this repo and the change has to be made in the Zapier UI. That is also why
> it is written down here: the durable is the only tracked artifact adjacent to it.

## Maintainer notes

- Connection aliases `notion_wf` (Notion, **work.flowers** workspace — never the Knoxx one) and `xero_wf` (Xero work.flowers), resolved at run/publish time via `--connections`.
- **Test with `previewOnly`, not a live run.** Xero's Create/Update Contact upserts on name, so a careless test against a real company overwrites that contact's people in the production ledger. Preview does Notion reads only.
- `previewOnly` deliberately walks *past* the already-in-Xero guard and reports it as `wouldSkip`. Every company that currently has a `Primary Billing Contact` also already has a Xero id, so returning at the guard would make the two-person shape impossible to exercise without writing.
- **When the button fires on a Company with several deals, the first entry of the `Deals` relation wins** — the same arbitrary choice the classic Zap made. It only matters for picking the secondary contact person; the company, name and account number are unaffected. Firing from the Deal instead removes the ambiguity.
- The Xero contact id is dug out of the action result defensively (`ContactID` / `contact_id` / `id` / nested `Contacts[0]`), because the action's output key spelling is not contractual. If none matches, the contact is still created and the write-back is skipped with a `WARNING` log rather than failing the run.
- Notion property names are hoisted to constants at the top of [workflow.ts](workflow.ts); the CRM schema is the thing most likely to drift under this workflow.
