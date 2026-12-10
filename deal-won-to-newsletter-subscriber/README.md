# deal-won-to-newsletter-subscriber

A deal is moved to **Closed Won** in Notion → subscribe that deal's contact to the Buttondown newsletter.

Two deployments of the same `workflow.ts` (see `zap.json` `deployments[]`):

| Deployment | Trigger | Role |
| --- | --- | --- |
| `poll-status` | Native Notion trigger: *Updated Properties in Data Source Item* on Deals, watching **Status** only | The main path since 2026-12. Fires on every Status change; anything but Closed Won is skipped for free. |
| `catch-hook` | Webhooks by Zapier catch hook | The original deployment, served by the Notion Deals "won" automation until 2026-12. Now for replays by hand (`{"pageId": "…"}`) and as a fallback. |

Migrated from the classic Zap **"Deal Won -> Add Lead Contact to Mailing List"**.

Sibling of [`notion-contact-to-newsletter-subscriber`](../notion-contact-to-newsletter-subscriber/), which does the same thing from a manual button press on a Contact. They were deliberately kept separate rather than merged: each stays independently disableable, and each Notion sender posts to exactly one URL.

## Cutover to the native trigger (2026-12)

Dennis prefers native Zapier triggers to Notion database automations, which live only in the Notion UI and are easy to lose track of. Once `poll-status` is published, **remove this Zap's webhook action from the Notion Deals "won" automation** (automation `27291b07-11ac-8099-a067-004dd71e8609`, action `27291b07-11ac-808f-8353-005a37474578`; leave any other actions on it alone). While both are on, one win starts two runs that race on the Buttondown pre-check, and the loser can get Buttondown's "blocked by your firewall" reply to a duplicate and fail loudly.

## Original cutover (2026-08-10)

The Notion **Deals** automation posts here, and the classic Zap is off. This durable is the only thing serving that automation.

```
https://hooks.zapier.com/hooks/catch/20495893/CqdlciNMGmX51pfG/
```

Both confirmed by Dennis; the classic Zap's state is not machine-verifiable, since classic Zaps are exposed by neither the SDK CLI nor the MCP connector.

> Use `webhook_url` above — **never** the `trigger_url` in `zap.json`, which is Zapier-internal.

**First traffic** was run `019fedfe-5f17-…` (2026-08-10T23:24:58Z): the wiring-up test click, delivering `{"querystring":{}}`. It returned `{skipped: "empty-payload"}` and did **not** raise — the guard working in production. No real won-deal event has reached it yet.

## Workflow

```mermaid
flowchart TD
    A0[Native trigger: a deal's Status changed] --> B
    A[catch hook: Deals automation payload or a hand replay] --> B{empty payload?}
    B -- yes --> B1[["skip: empty-payload"]]
    B -- no --> C{page id extractable?}
    C -- no --> C1[["throw — real event, unknown shape"]]
    C -- yes --> D{Status and Contact Email readable from the payload?}
    D -- yes --> E
    D -- "no (bare id, odd shape)" --> D1[Notion REST: read the deal page — 1 task]
    D1 --> E{archived or in trash?}
    E -- yes --> E1[["skip: deal-page-archived"]]
    E -- no --> S{Status is Closed Won?<br/>automation payload: taken as yes}
    S -- no --> S1[["skip: not-closed-won"]]
    S -- yes --> G{any addresses?}
    G -- no --> G1[["skip: no-contact-email"]]
    G -- yes --> H[for each distinct address]
    H --> I[Buttondown: search subscriber]
    I --> J{already a subscriber?}
    J -- yes --> J1[["short-circuit: alreadySubscribed"]]
    J -- no --> K[Buttondown: write subscriber<br/>automatically_activate]
```

## The Buttondown firewall finding

**Buttondown answers a re-subscribe of an existing address with `This subscriber was blocked by your firewall`** — a `partner_error` at HTTP 200, *not* an "already exists" message, and indistinguishable from a genuine firewall refusal of a brand-new address.

Reproduced live on 2026-08-10 (run `019febef-133f-…`): it burned all five step retries and failed the run. A re-won deal would have produced a hard error alert.

So the workflow **looks before it writes**: `search subscriber` first (a miss returns `{data: []}`, not an error), short-circuit if found, and only then create. Catching the message instead would have been wrong — it would also swallow a real firewall refusal, and a lead silently not subscribed is worse than an alert. Any refusal that survives the pre-check is real and fails loudly, by design.

The narrow `already exists` catch that remains covers one thing only: the race where the sibling button Zap subscribes the same address between the check and the write.

## Why the page is no longer re-read (2026-12)

Until 2026-12 every run re-read the deal page (1 task), on the theory that the `Contact Email` rollup in the webhook snapshot could be stale. It can't be here: what fires this Zap is a **Status** change, not a change to the Contact relation the rollup follows, so the rollup in the snapshot is the current one. Both triggers carry it:

- **Native trigger item:** flattened properties, so `Status` is a string and `Contact Email` an array of addresses. Both are read straight off the item.
- **Deals automation payload:** REST-shaped properties, limited to what the automation sends. That includes `Contact Email` but **not** `Status`, so this path relies on the automation's own Closed Won condition.

The page is still read when the payload is a bare id (a hand replay) or when `Status` or `Contact Email` comes in a shape the parser doesn't know. That read checks `Status` is still Closed Won. An unreadable value never counts as "no email", because that would skip a real lead.

**Mistaken wins.** On 2026-12-09 a deal marked Closed Won by mistake (Cebufirst) subscribed its contact. Nothing here makes that easier. Every path except the old automation payload checks Status, and the trigger is instant (a Notion webhook; a run starts within about a minute of the edit), so a Status change to Closed Won subscribes the contact before there is time to correct it. Its first version set `_zap_polling_interval_minutes: 15`, which an instant trigger ignores; it was removed on 2026-12-10.

## Expected cost

About two won deals a month (run history shows three real ones between 2026-11-02 and 2026-12-09), so the saving is a few tasks a month. Status changes that aren't wins are skipped before any paid call, so they cost nothing.

| Path | Tasks |
| --- | --- |
| Won, contact already subscribed | 1 (Buttondown search) — was 2 |
| Won, new subscriber | 2 (search + create) per address — was 3 |
| Not Closed Won, archived, no contact email, empty ping | 0 (no-contact-email and archived were 1 before) |
| Hand replay or unreadable payload | +1 (page read) |

## What changed vs the classic Zap

| Change | Why |
| --- | --- |
| Empty-payload guard | A catch URL is public and gets pinged during setup. An empty body returns `{skipped: "empty-payload"}` instead of raising. A payload with content but no page id still throws. |
| Subscribes **every** distinct address in the rollup | The classic Zap mapped the flattened `array[]email`; on a multi-contact deal that sends Buttondown one comma-joined, unusable string. |
| Re-read the deal page (until 2026-12) | Now trusts the trigger's snapshot; see above. |
| Skips any deal whose Status isn't Closed Won (since 2026-12) | The native trigger fires on every Status change. |
| Empty rollup → `skipped`, not a halt | The classic `Contact Email Populated` filter halted silently. |
| Archived/trashed deal → `skipped` | New guard. |
| Subscriber pre-check | See the firewall finding. Makes a re-won deal idempotent. |

## Bindings

| Thing | Value |
| --- | --- |
| Notion connection | `02b73654-15c8-85c3-b16a-07304d2beb17` — **work.flowers**, never `Knoxx \| Dennis #2` |
| Notion data source | Deals `21a91b07-11ac-808d-9657-000b1390d20b` (read only) |
| Properties read | `Status` (only Closed Won subscribes), `Contact Email` (rollup) |
| Native trigger | `NotionCLIAPI@2.41.1` `updated_data_source_item_properties`, watching `eog%3F` (Status), instant (Notion webhook) |
| Buttondown connection | `02b2a81f-2fcf-8e3d-9219-826e4ffe4fbe` (`workflowers`) |

Repo rule 5 (default templates) does not apply: no Notion page is ever created.

## Verified 2026-12-10 (native trigger)

A test deal linked to Dennis's own contact (already subscribed) was moved from Lead to Closed Won at 10:32Z, then trashed.

| Deployment | Run | Result |
| --- | --- | --- |
| `poll-status` | `01a25f82-b1ce-7c0b-83c2-e92549bcbfcd` | Fired 10 s after the edit. `source: "trigger"`, no page read; already subscribed, short-circuited (1 task) |
| `catch-hook` | `01a25f82-bc24-7c76-b100-384fbd5f2210` | The Deals automation, still on then. Same result from the payload (1 task) |

The native item flattens the rollup to `[{"type": "email", "email": "…"}]`, which `flatEmails` reads. Status comes as the plain string `"Closed Won"`. A Notion automation also linked the contact's Company (workFlowers) to the deal on its own. No other Zap ran, on create or on the win.

## Verified 2026-08-10

| Path | Run | Result |
| --- | --- | --- |
| Main | `019febf5-e9d0-754c-aa5a-f60f32fdca31` | deal `1d8004ce-…` ("Terrascope — GTM Automation") → rollup gave `jochen@terrascope.com` → already subscribed, short-circuited |
| Ping | `019febf6-54e7-7468-af4c-5910010b2d0b` | `{"querystring":{}}` → `{skipped: "empty-payload"}` |

The main-path deal was chosen so the run exercised page fetch, rollup extraction and the subscriber pre-check end to end **without creating a subscriber**.

**Not tested: the create branch.** Every address reachable from a real won deal is already subscribed, and exercising it would have added a real person to the live mailing list. The first genuinely new lead is worth watching.
