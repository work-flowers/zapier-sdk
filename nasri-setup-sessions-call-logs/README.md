# nasri-setup-sessions-call-logs

Logs Nasri's Cal.com bookings in Notion. When a booking appears on the `nasri@work.flowers` calendar, the Zap creates a page for it with the invitee's email, the call time, the booking description, status **Upcoming** and Nasri as consultant.

- Notion Expert Setup Sessions go to the **Setup Calls** database.
- Discovery calls are meant to go to the **Nasri Discovery Calls** database. This does not work yet, see [Known issues](#known-issues).

**Status:** ✅ Enabled, live since 2026-12-21. It replaces the classic Zap `342346038`, which was off when checked on 2026-12-23. The Zap was built and published in the Zapier editor, then added here; `workflow.ts` is the live source, unchanged.

[Open in the Zapier editor](https://zapier.com/workflow/01a0e72f-2767-7f55-84eb-9e99d42553ec)

## What it does

```mermaid
flowchart TD
    A["Google Calendar: New or Updated Event<br/>(nasri@work.flowers)"] --> B{"Description mentions<br/>notionpartners.cal.com?"}
    B -- no --> S1(["skip: not-calcom-booking"])
    B -- yes --> C{"Has an event id?"}
    C -- no --> S2(["skip: missing-event-id"])
    C -- yes --> D["Event map Table:<br/>look up the event id"]
    D --> F{"Already logged?<br/>⚠️ always 'no' today"}
    F -- "yes, discovery call" --> S3(["skip: already logged"])
    F -- "yes, setup session" --> U["Notion: update name,<br/>status and call date"]
    F -- no --> G{"Description contains<br/>nasri-work/30mins-workflowers?<br/>⚠️ not in the booking checked"}
    G -- yes --> H["Notion: create page in<br/>Nasri Discovery Calls"]
    G -- no --> I["Notion: create page in<br/>Setup Calls"]
    H --> J["Event map Table:<br/>store event id and page id"]
    I --> J
```

## Known issues

Both were found on 2026-12-23 and are in the live version. They are recorded here, not fixed, because this change only brings the Zap into the repo.

1. **Every change to a booking creates another Notion page.** The code decides whether an event was already logged from `_zap_search_was_found_status`, and reads the page id from `data__f2`. A Table hit has neither: it comes back as `data[0].old.data.f2`. So the lookup never matches, the update branch never runs, and a second page and Table row are created. In the first two days this happened to four bookings (runs `01a29811-eb9f-7d1a-9f46-7776739ff2d6`, `01a29827-f20f-72fc-95df-efb0b69e16c8`, `01a29a4b-6bd9-7d54-825e-e92d6f4c74ca`, `01a29fa6-7faa-7a91-98a0-6bdc7ecf7f26`).
   - **When fixing it, look at the update branch too.** It always sets Call Status to **Upcoming**, so once it runs, editing a past event would overwrite **Completed** or **No-show (by client)**.
   - Events with duplicate rows in the Table will match whichever row the lookup returns first.
2. **Discovery calls go to Setup Calls.** The code looks for `nasri-work/30mins-workflowers`, the booking page's address. The one real discovery booking checked does not contain it: Cal.com only adds a `notionpartners.cal.com/booking/<id>` link. Its title does start with `Discovery Call with Nasri`, which would be a better test. No discovery call had been booked through the live Zap when this was written.

## Trigger

Google Calendar `event_updated` (`GoogleCalendarCLIAPI@1.16.0`) on `nasri@work.flowers`, with recurring events not expanded. It fires for every event on the calendar, not only Cal.com bookings.

## Connections and data

| What | Id |
| --- | --- |
| Google Calendar (trigger) | `020be7ad-df93-8bb7-b307-8266ac40fc5d` |
| Notion, `notion_wf` ("work.flowers \| Nasri Nasir") | `02b5ab57-87c7-857d-9590-7fe75e56afbc` |
| Setup Calls data source | `2e291b07-11ac-8174-bbba-000b8f484c55` |
| Nasri Discovery Calls data source | `0106ac84-661a-4d9e-b002-8a725d39409d` |
| Event map Table (f1 = event id, f2 = Notion page id) | `01KEH005N86DYJF1J9A0C8WY9Y` |

**This Zap uses Nasri's Notion connection on purpose**, not the shared one named in `CLAUDE.md`. Nasri asked to keep it off Dennis's connection.

## Before a merge republishes this Zap

- **Clear the open draft.** The editor holds a draft called "Proposed fix" (`01a29745-c262-7c1a-8dbd-a148529c7cd6`). Its code is identical to the live version, but the publisher refuses any Zap with an open draft.
- **Check sharing.** The pipeline publishes as the CI identity, not as Nasri. On 2026-12-23 Nasri's Google Calendar connection was not shared, and the Notion one was shared but not with everyone. Whether CI can use them, and the Table, has not been tested. [`gcal-block-sweep-peter`](../gcal-block-sweep-peter/) needed the same step.

## Expected cost

| Path | Tasks per run |
| --- | --- |
| Not a Cal.com booking (skip) | 0 |
| Booking logged or updated | 1 (one Notion write; Table steps are free) |

**About 750 runs and 160 tasks a month.** This is scaled up from the first 44 hours live (2026-12-21 06:12 to 2026-12-23 02:43 UTC): 46 runs, of which 10 wrote to Notion. That is a short sample just before Christmas, so treat it as rough.

## Maintainer notes

- Pages are created with the database's default template. If there is none, a second step creates the page without it.
- The code names `TableCLIAPI@1.27.1` directly. Version 1 of this Zap ran on 1.26.0, which Zapier has retired, and both of its booking runs failed.
- A cancelled booking is not handled: nothing reads the event's status.
