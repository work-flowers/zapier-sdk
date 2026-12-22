# agreement-send-for-signing

Press **Send to eSignatures** on a row in the Notion **Agreement Pipeline** database, and this Zap
turns the row's page body into an eSignatures.com **draft** contract. The draft link goes into
the row's `eSignatures contract` property, Status becomes `Ready to send`, and a page comment
@mentions whoever pressed the button. Nothing goes to a
signer: you review the draft in eSignatures and send it from there.

One Zap for every agreement type. It replaces three per-type deployments
([`sow-send-for-signing` and `project-addendum-send-for-signing`](../esignatures-send-for-signing/),
and [`notion-nda-to-esignatures-draft`](../notion-nda-to-esignatures-draft/)), all disabled at
the TKT-1092 cutover on 2026-12-04. Built in TKT-1088. A new Document type needs no code: any
type not in `DOC_TYPES` in [`workflow.ts`](workflow.ts) drafts with the bare shell and the
Signatory as signer 1 (the last row of the table below). Add an entry only for a type that needs
another shell, a Consultant signer, or a required Parent / Counterparty.

- **Trigger:** Webhooks by Zapier catch hook (`WebHookCLIAPI@1.2.2` / `hook_v2`). The sender is
  the Agreement Pipeline **Send to eSignatures** button property, whose *Send webhook* action
  points at `trigger.webhook_url` in [`zap.json`](zap.json) once the first publish has issued it.
- **Data source:** Agreement Pipeline, `42491b07-11ac-8198-b685-000bf23f6e17`. A page from any
  other data source throws. Nothing here touches the Signed Agreement Register.
- **Contract text:** the row's page body, via Notion's `GET /v1/pages/{id}/markdown`.
- **Row properties:** taken from the button payload, which carries the whole page. The Zap
  reads the page itself (1 task) only when the payload is not complete, see below.
- **eSignatures app:** the public `EsignaturesioCLIAPI` app for every call. Its `create_contract`
  takes the body as `placeholder_fields_markdown_map.contract-body` plus signer 1.
- **The draft has one signer, the counterparty (signer 1). The Zap does not add Dennis.** Before
  sending, Dennis ticks *Add myself as signer* with *Auto sign* in eSignatures, so his saved
  signature is applied once signer 1 has signed and he gets no request. Changed 2026-12-11: from
  2026-12-04 the Zap created Dennis as signer 2 with `zapier_signer_auto_sign_2: "yes"` (the API's
  per-signer `auto_sign`), but on a real SOW sent from such a draft Dennis still got a "view and
  sign" email, so the API flag did not do what the UI checkbox does. A resend of an older draft
  leaves the Dennis signer it already has.
- **When signer 1 is Dennis himself** (the Signatory's or Override email is
  `dennis@work.flowers`, e.g. a sole-director written resolution), he is that one signer and signs
  it himself, as before.

## Config by Document type

| Document type | eSignatures shell | Signer 1 | Required before drafting | Title |
| --- | --- | --- | --- | --- |
| SOW – Fixed project, SOW – Full retainer, SOW – Support retainer | Scope of Work (`6eaa0583…`) | Signatory contact | Signatory with a name and email | `Scope of Work – <Counterparty> (AGR-n)` |
| Order form | Scope of Work (`6eaa0583…`) | Signatory contact | Signatory with a name and email | `Order Form – <Counterparty> (AGR-n)` |
| Project addendum | Consultant Project Addendum (`443d6bed…`) | Consultant (Notion person) | Consultant with an email, Parent agreement | `Project Addendum – <Counterparty> (AGR-n)` |
| NDA | Mutual NDA (`6325d51d…`) | Signatory contact | Signatory with a name and email, Counterparty | `Mutual NDA – <Counterparty> (AGR-n)` |
| Consulting agreement | Scope of Work (`6eaa0583…`), **interim** | Signatory contact | Signatory with a name and email | `Consulting Agreement – <Counterparty> (AGR-n)` |
| Amendment | Scope of Work (`6eaa0583…`), **interim** | Signatory contact | Signatory with a name and email | `Amendment – <Counterparty> (AGR-n)` |
| Any other type (e.g. Resolution) | Scope of Work (`6eaa0583…`) | Signatory contact | Signatory with a name and email | `<Document type> – <Counterparty> (AGR-n)` |

- **Override email** wins over the Signatory's `Signer email` rollup, and over the Consultant's
  Notion email, on every type.
- **A Consultant with no name** on their Notion account signs under their Notion email (or the
  Override email when they have none) rather than being refused. Notion API 2026-12-01 returns such a
  person's `name` as `null`; earlier versions returned their email.
- **Counterparty** is the registered legal name, typed by hand. It is signer 1's company and goes
  in the title. It is not derived from `Companies`, which often holds a trading name and has no
  entry for an individual consultant. With no Counterparty, the title uses `Agreement Name`.
- **The title ends with the row's pipeline ID**, e.g. `Mutual NDA – Acme Pte. Ltd. (AGR-12)`, so
  the signed copy carries the reference the Agreement File Analyzer links an executed copy by.
  Without it, the agent falls back to matching on content, which missed AGR-5 in the TKT-1089
  test. Drafts created before this change keep their old title (eSignatures cannot rename).
- **Shell templates** (read back 2026-11-27, unchanged): Scope of Work and Consultant Project
  Addendum are exactly `{{contract-body}}`. Mutual NDA is `{{ contract-body }}`, a page break,
  and a *Signatory Details* section with a required *Title / Designation* field for every signer.
  Consulting agreement and Amendment have no shell of their own yet, so they use the bare Scope of
  Work one until Dennis decides (see the PR). Changing that is one constant, `TPL_GENERIC`.

```mermaid
flowchart TD
    A[Agreement Pipeline button<br/>POST to catch URL] --> B{Empty ping?}
    B -- yes --> Z1[skip: empty-payload]
    B -- no --> C[Extract page id<br/>throw if none]
    C --> C2{Payload has the page<br/>and every property used?}
    C2 -- yes --> E{Parent is Agreement Pipeline?}
    C2 -- no --> D[GET page properties]
    D --> E
    E -- no --> Z2[throw: wrong database]
    E -- yes --> F{Document type set,<br/>Status not done,<br/>required properties set?}
    F -- no --> K[Comment on the page<br/>@mentioning the clicker,<br/>saying why] --> Z3[skip]
    F -- yes --> G[Mapping Table: Contract ID for this page<br/>free]
    G --> H{Contract on the row<br/>or in the Table?}
    H -- no --> M
    H -- yes --> I[eSignatures query_contract]
    I --> J{Its status}
    J -- signed / sent / other --> K
    J -- withdrawn / not found --> M
    J -- draft --> M
    M[GET page body as markdown<br/>throw if truncated] --> N[Normalise Notion markdown]
    N --> O{Body empty, or a bracketed<br/>placeholder left?}
    O -- yes --> K
    O -- no --> P[Strip inline-code formatting]
    P --> Q{Existing draft?}
    Q -- yes --> R[update_contract_placeholder_fields<br/>+ update_signer if signer 1 changed]
    Q -- no --> S[create_contract, maxAttempts 1<br/>shell by Document type<br/>signer 1 only; save_as_draft]
    R --> T[PATCH row: eSignatures contract = draft link,<br/>Status = Ready to send]
    S --> T
    T --> U[Mapping Table: find by Page ID, update or create<br/>Page ID + Contract ID + Agreement Type = Agreement]
    U --> V[Comment on the page<br/>@mentioning the clicker,<br/>with the draft link]
```

## Guards

| Case | What happens |
| --- | --- |
| Empty ping (`{}`, `null`, `""`, `{"querystring":{}}`, double-encoded) | Skip, no error |
| Payload with content but no page id (`{"foo":1}`, `{"data":{}}`, `{"data":{"id":""}}`) | Throws (repo default) |
| Page not in Agreement Pipeline | Throws: the button or a replay is wired to the wrong place |
| Document type empty | Page comment, skip. A type not in the config drafts with the default (table above) |
| Status `Sent for signature`, `Signed`, `Cancelled` or `Lapsed` | Page comment, skip |
| A required property missing (table above) | Page comment naming each one, skip |
| Existing contract `signed`, sent, or any status other than draft/withdrawn | Page comment, nothing changed |
| Existing contract still a `draft` | Updated in place: body, and signer 1 if name, email or company changed. Never a second draft |
| Existing contract `withdrawn` or deleted | A new draft replaces it |
| Markdown export truncated, or blocks Notion could not export (listed, or an `<unknown>` tag in the text) | Throws: a contract missing a clause is worse than none |
| Empty body, or a bracketed inline-code placeholder left (`` `[Short name]` ``) | Page comment listing them, skip |

A user mistake never throws; it gets a comment on the page and a clean skip. The comment call
never throws either.

**A finished draft gets a comment too** (since 2026-12-22): "Draft created" or "Draft updated", with
the draft link. It is posted last, after the row and the Mapping Table are written, and a failed
comment never fails the run.

**Every comment opens with an @mention of whoever pressed the button** (since 2026-12-22), taken from
`source.user_id` in the button payload. A replay by page id has no clicker, so its comment has no
mention. If Notion rejects the mention (400 or 404), the same comment is posted without it.

## Maintainer notes

- **Contract with `esignatures-status-to-notion` (TKT-1089).** Mapping rows written here have
  Agreement Type = `Agreement` (exact string), Page ID = the pipeline page id, and Contract ID =
  the eSignatures contract id. `eSignatures contract` on the row holds the draft URL, which
  contains the contract id; the status sync's fallback search depends on that. This Zap sets
  Status to `Ready to send` only. Change none of these without changing that Zap too.
- **Reads the page as Notion-flavored Markdown (`markdown_version=v2`)** since 2026-12-04, because Notion is
  retiring the older format on every API version. `normalizeNotionMarkdownV2` turns its tags (`<b>`,
  `<code>`, `<image>`, `<quote>`, `<column ratio>` …) back into plain Markdown before the conversion below;
  inline code has to come back as backticks for the placeholder check to work. A block Notion can't export
  arrives as an `<unknown>` tag that is *not* listed in `unknown_block_ids`, so the text is checked too.
  `npm test` here runs `markdown.test.mjs`, which covers the conversion on v2 fixtures and fails if the
  four copies of the normaliser drift apart.
- **The markdown normaliser is copied verbatim** from
  [`esignatures-send-for-signing/shared.ts`](../esignatures-send-for-signing/shared.ts) (checked
  byte-identical 2026-11-27). A fix belongs in every copy until the old Zaps are retired.
- **Placeholders apply to every type**, not only NDAs: any inline-code span whose whole content
  is in square brackets stops the run. Inline-code formatting is then stripped from the whole
  body, because eSignatures' Extended Markdown reads a backticked span at the end of a line as a
  signer-field config. Fenced code blocks are left alone.
- **`create_contract` runs once.** It is not idempotent. A failed run is readable instead, and
  pressing the button again is the retry. The PATCH and the Table write keep default retries
  because replaying them lands in the same state.
- **On an update, signer 1 is matched by `signing_order` "1"**, not by email, so a test row
  addressed to Dennis's own email still updates the right signer. Any other signer on the draft
  (Dennis, added in the UI or by an older version of this Zap) is left alone. Neither eSignatures
  app can rename a contract, so a draft with a changed title (`titleStale`) is reported in the run
  output, not fixed.
- **Two quick clicks can create two drafts.** Both runs read an empty link before either writes
  one. Durables have no lock (see the shared rules); the cost is one stray draft to delete.
- **Properties come from the button payload (since 2026-12-10).** The *Send webhook* action posts
  the whole page (`data.object`, `data.id`, `data.parent`, `data.properties`, rollups computed),
  so the paid `GET /v1/pages/{id}` is skipped. Notion **silently drops** any property restricted
  from the automation rather than sending it empty, so `payloadPage` uses the payload only when it
  is the requested page, has its parent data source, and has **every** property in `P`;
  otherwise the run reads the page as before. A replay by bare page id or `{ pageId }` always
  reads. The run output's `propertiesFrom` says which happened. Adding a property to `P` keeps
  this safe: until the button sends it, runs fall back to the read. `payload.test.mjs`
  (`npm test`) covers it. The page **body** is still read: no payload carries it.
- The row is written with raw Notion REST (`PATCH /v1/pages`), not `update_database_item`,
  because the action's schema cache lags newly created databases.
- Repo rule 5 (default templates) does not apply: the Zap only updates an existing page.
- **A Notion divider becomes a PDF page break** in eSignatures (`---`).

## Cost

Every Notion read, Notion comment and eSignatures call is 1 task; Table reads and writes are free.

| Path | Tasks |
| --- | --- |
| First send (body, create, PATCH, comment) | 4 |
| Resend of an unsent draft (query, body, update body, PATCH, comment) | 5, or 6 when signer 1 changed |
| Resend after a withdrawn or deleted contract (query, body, create, PATCH, comment) | 5 |
| Refused on properties (comment) | 1 |
| Refused on an existing signed or sent contract (query, comment) | 2 |
| Refused on the body (body, comment) | 2, or 3 on a resend |
| Comment re-posted because its @mention was rejected | no extra: the rejected call is free |
| Empty ping | 0 |

Add 1 task to any row when the page has to be read: a replay by page id, or a payload missing a
property (see Maintainer notes). Before 2026-12-10 every run paid that read.

**Expected volume:** a handful of agreements a month, each sent once or twice while it is
reviewed. That is roughly 10–20 runs and 40–100 tasks a month.

## Verification

| Case | Result |
| --- | --- |
| Types: `tsc --strict --noUnusedLocals` against durable 0.14.1 + sdk 0.115.1 | Clean |
| Publish-time analyzer (`validate-workflow`) | No issues |
| Normaliser vs `esignatures-send-for-signing/shared.ts` | Byte-identical |
| Payload shapes, local harness | The five empty shapes skip; the four content-but-no-id shapes throw |
| Row reading, local harness: NDA, SOW with override, addendum, missing Counterparty / Signatory / Consultant + Parent, empty and unknown Document type, Signed status | Right title, signer and refusal for each |
| 2026-12-10, local harness on AGR-30's properties: `Resolution` (not in the config), NDA, addendum, empty type | Resolution drafts as `Resolution – Dennis Chiuten (AGR-30)`, signer dennis@work.flowers; empty type still refused |
| Placeholders, local harness | Bracketed span reported; one inside a fence ignored; filled values printed without backticks; tables and nested lists survive |
| 2026-12-10, `payload.test.mjs` on the AGR-30 payload shape | Payload used, same title and signer as a read; dropping any one property, a bare id, `{pageId}`, another page's id or no parent data source each fall back to the read |
| Agreement Pipeline read with `notion_wf`, 2026-11-27 | 200; every property name matches the live schema |
| 2026-12-22, `comment.test.mjs`: clicker from the button payload, none on a replay; rejected mention, 5xx and network error | Mention first, then the text; one plain retry on 400/404 only; never throws. Whole workflow: a first send and a resend each end with one linked comment, and a rejected comment doesn't fail the run |
| **End to end** | **Not yet run** — needs the merge, the catch URL in the button, and a test NDA row addressed to Dennis |

## Setup

1. Merge (Dennis's go-ahead). The publish pipeline creates the Zap **disabled** and writes the
   catch URL into `zap.json` `trigger.webhook_url`.
2. Point the Agreement Pipeline **Send to eSignatures** button's *Send webhook* action at that
   URL.
3. `enable-workflow <workflow_id>`, set `enabled: true` in `zap.json`, and run the end-to-end
   checks in TKT-1088: a test NDA row addressed to Dennis drafts with the right body, tables and
   signers; a row with a placeholder left gets a comment and no draft; a second press updates the
   same draft.
