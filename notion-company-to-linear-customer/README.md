# notion-company-to-linear-customer

Notion Companies polling trigger (Deals relation changed) → create the company
as a **Linear customer** (bare domain + `COM-n` external id) and write the
customer id back to the Company.

Migration of the classic Zap **"Company Linked to Deal → Create Customer in
Linear"**.

- **Workflow ID:** `019feb0a-aa26-7322-9cb9-d744919fc0d7` (account-visible)
- **Trigger:** Notion `updated_data_source_item_properties` on Companies,
  watching the `Deals` relation (property id `giUg`) — a polling trigger, no
  external URL to cut over. Durable triggers have no polling-interval field;
  the classic Zap ran at the account default too (`polling_interval_override: 0`).
- **Editor:** <https://zapier.com/durables-editor/019feb0a-aa26-7322-9cb9-d744919fc0d7>

## Workflow

```mermaid
flowchart TD
    A["Notion polling trigger:<br/>Companies · Deals relation changed"] --> I{"Trigger item has every<br/>property read here?"}
    I -- no --> B["Read company page<br/>from Notion (1 task)"]
    I -- yes --> G{"Would create?<br/>(deal linked, no Linear id, has a name)"}
    G -- no --> C
    G -- yes --> T["[Table] Company IDs:<br/>COM-n id (free)"]
    T -- "no row / no id" --> B
    T -- found --> C
    B --> C{"Deals relation<br/>populated?"}
    C -- no --> S1(["Skip"])
    C -- yes --> D{"Linear Customer ID<br/>already set?"}
    D -- yes --> S2(["Skip — already in Linear"])
    D -- no --> E["Linear: createCustomer<br/>name + domain (from Website) + COM-n external id"]
    E -- "domain already held" --> S3(["Skip — Linear already has a customer on that domain"])
    E -- "external id already held" --> S4(["Skip — Linear already has a customer on that external id"])
    E --> F["PATCH company:<br/>Linear Customer ID = customer id"]
```

## Reading the company (since 2026-12-10)

The run reads the company from the **trigger item**, not from Notion. The
native trigger's item is the page with its properties flattened to plain values
(`Company Name`, `Website` and `Linear Customer ID` as strings, `Deals` as an
array of page ids), and it includes properties with property-level permissions.
It never includes the `ID` unique id, so a run that is about to create a
customer reads `COM-n` from `[Table] Company IDs` (`Notion Company ID`, keyed on
`Notion Page ID`), which
[`notion-companies-to-zapier-table`](../notion-companies-to-zapier-table/)
keeps in sync. Table reads are free.

The run reads the page from Notion instead (1 task) when:

- the input is not a trigger item for this page (a hand replay with a bare id,
  or `{"data": {"id": …}}`);
- the item is missing `Company Name`, `Website`, `Deals` or `Linear Customer ID`,
  or one of them has an unexpected shape (logged as `missing-properties: …` or
  `unexpected-shape: …`), rather than guess a value;
- the company would be created but its table row is missing or has no `COM-n`
  id (a company too new for the mirror).

Trusting the item's `Linear Customer ID` is safe against a stale snapshot: the
write-back doesn't touch `Deals`, so it never re-triggers this Zap, and if two
runs did both try to create, Linear refuses the second on the shared `COM-n`
external id (handled below).

## Cost

About 1 run a week (a company's Deals relation changing). Runs are rare
enough that this is about correctness of the estimate, not volume.

| Path | Tasks |
| --- | --- |
| Skip (no deal, already in Linear, no name) | 0 |
| Create, `COM-n` found in the table | 2 (createCustomer + PATCH) |
| Create, table miss, or an unusable trigger item | 3 (+ the Notion read) |

Before 2026-12-10 every run read the page first: 1 task on a skip, 3 on a create.

## What changed vs the classic Zap

- **[Table] Company IDs is only a free cache.** The classic Zap found the
  table row to read the `COM-n` id (f11) and guard on f7; the durable guards on
  the trigger item's `Linear Customer ID` and reads `COM-n` from the table only
  when it is about to create (see above). A table miss falls back to reading
  the page, so it can no longer error the run, and
  [`notion-companies-to-zapier-table`](../notion-companies-to-zapier-table/)
  mirrors the written id back into f7.
- **`domains` gets a bare hostname** parsed out of the `Website` url (classic
  passed the raw url value). `www.` is stripped.
- **Existing records hold domains, not UUIDs, in `Linear Customer ID`** — the
  classic Zap's mapping put e.g. `tanninroad.com.au` there instead of the
  Linear customer UUID. The guard only asks "non-empty?", so those records are
  correctly skipped; the durable writes real UUIDs going forward.

## A domain or external id Linear already holds

`createCustomer` rejects a company whose `Website` domain **or** `COM-n`
external id another Linear customer already holds — `A customer with one of
these domains already exists` and `A customer with one of these external IDs
already exists`. Zapier reports both as a `partner_error` at **HTTP 200**,
which the durable runtime treats as retryable, so the step makes five identical
attempts and the run reports only:

> Step "create-linear-customer" exhausted all retry attempts.

That names neither Linear nor the reason (Zapier Error Triage ticket 52:
Masjid Al-Falah / `alfalah.sg`, 2026-09-23, domain; National University of
Singapore, 2026-10-16, external id). The workflow now matches each sentence
narrowly, stops, and returns `skipped: "linear-domain-already-exists"` or
`skipped: "linear-external-id-already-exists"` with the company, the domain and
the `COM-n` external id — so the run is green and the reason is in the run
output. Every other failure (a genuine firewall refusal, a 5xx, a rate limit)
still throws and stays retryable.

Nothing is written back to `Linear Customer ID` on either path: there is no
customer id to write, and a sentinel value would masquerade as one. The company
stays unlinked until someone points it at the existing Linear customer —
Linear's Zapier app exposes only *Find Customer by ID*, so there is no domain
or external-id lookup to resolve it in code. If one appears, this branch can
write the id back and close the loop.

A domain collision usually means the company is genuinely already in Linear
(created before the 2026-08-10 cutover, or by hand), but a **duplicate Notion
Companies record** for the same domain produces the same message — worth
checking which before linking. An external-id collision is tighter: `COM-n` is
unique to one Notion record, so it pins the exact existing customer — the
company is already in Linear and its `Linear Customer ID` was lost or never
written (the classic Zap's mapping left domains there). Searching Linear for
the external id finds the customer in one step, so linking it by hand is easy.

## Testing

`run-durable` on 2026-08-10 (guard path, no side effects): company
`39e91b07-11ac-8184-9d3f-f8868d285989` (Tannin Road, 1 deal linked, id already
set) → `skipped: already-in-linear`. The `createCustomer` inputs (`name`,
`domains`, `externalIds`) are field-verified against the live connection;
watch the first live run after cutover.

The collision branches (2026-09-23 domain, 2026-10-16 external id) are **not**
exercised by that test — they are reached only by live collisions. Both
predicates are pure exported functions (`isDomainAlreadyExistsError`,
`isExternalIdAlreadyExistsError`) so they can be tested without a run; they
were verified offline against the exact error objects recorded in the ticket's
run journals — both sentences, the wrapped `StepExhaustedError` cause chain,
and negative cases (a rate limit and a 5xx still throw and stay retryable).

## Cutover

**Complete as of 2026-08-10.** The classic Zap **"Company Linked to Deal ->
Create Customer in Linear"** was disabled — confirmed by Dennis. Not
machine-verifiable: classic Zaps are exposed by neither the SDK CLI nor the
MCP connector.

## Maintainer notes

- Connections: `notion_wf` = work.flowers Notion
  (`02b73654-15c8-85c3-b16a-07304d2beb17`), `linear_wf` =
  `02657f6e-5360-8418-ba05-cb02eb2b95f5` (work.flowers Dennis).
- The trigger item is the source of the company's properties; the page is read
  from Notion only as a fallback (see "Reading the company"). The item parser,
  `snapshotFromTriggerItem`, is an exported pure function.
