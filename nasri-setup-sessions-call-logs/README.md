# nasri-setup-sessions-call-logs

Logs Nasri's Cal.com bookings in Notion. When a booking appears on the `nasri@work.flowers` calendar, the Zap creates a page for it with the invitee's email, the call time, the booking description, status **Upcoming** and Nasri as consultant.

- Notion Expert Setup Sessions go to the **Setup Calls** database.
- Discovery calls go to the **Nasri External Discovery Calls DB**.

When a booking that is already logged changes, the Zap updates the name and call time on its existing page.

**Status:** ✅ Enabled, live since 2026-12-21. It replaces the classic Zap `342346038`, which was off when checked on 2026-12-23. The Zap was built and published in the Zapier editor, then added to this repo with two fixes (see [History](#history)).

[Open in the Zapier editor](https://zapier.com/workflow/01a0e72f-2767-7f55-84eb-9e99d42553ec)

## What it does

```mermaid
flowchart TD
    A["Google Calendar: New or Updated Event<br/>(nasri@work.flowers)"] --> B{"Description mentions<br/>notionpartners.cal.com?"}
    B -- no --> S1(["skip: not-calcom-booking"])
    B -- yes --> C{"Has an event id?"}
    C -- no --> S2(["skip: missing-event-id"])
    C -- yes --> D["Event map Table:<br/>look up the event id"]
    D --> F{"Already logged?"}
    F -- yes --> U["Notion: update name and call date<br/>(Call Status is left alone)"]
    F -- "yes, but the row has no page id" --> E1(["throw"])
    F -- no --> G{"Title contains<br/>Discovery Call with Nasri?"}
    G -- yes --> H["Notion: create page in<br/>Nasri External Discovery Calls DB"]
    G -- no --> I["Notion: create page in<br/>Setup Calls"]
    H --> J["Event map Table:<br/>store event id and page id"]
    I --> J
```

## How bookings are recognised

- **Any Cal.com booking:** the description contains `notionpartners.cal.com`. Cal.com adds a reschedule link with that address to every booking.
- **Discovery call:** the title contains `Discovery Call with Nasri`, in any case. The description can't be used, because its link is a generic `/booking/<id>` that doesn't say which page was booked. **If the event type is renamed in Cal.com, update `DISCOVERY_CALL_TITLE`**, or discovery calls will go to Setup Calls.
- **Already logged:** the event id has a row in the event map Table. A match comes back as `data[0].old.data.f2`, and no match is an empty `data` list.

An update never touches **Call Status**. By the time a booking is edited it may already say Completed or No-show, and resetting it to Upcoming would lose that.

## Trigger

Google Calendar `event_updated` (`GoogleCalendarCLIAPI@1.16.0`) on `nasri@work.flowers`, with recurring events not expanded. It fires for every event on the calendar, not only Cal.com bookings.

## Connections and data

| What | Id |
| --- | --- |
| Google Calendar (trigger) | `020be7ad-df93-8bb7-b307-8266ac40fc5d` |
| Notion, `notion_wf` ("work.flowers \| Nasri Nasir") | `02b5ab57-87c7-857d-9590-7fe75e56afbc` |
| Setup Calls data source | `2e291b07-11ac-8174-bbba-000b8f484c55` |
| Nasri External Discovery Calls DB data source | `0106ac84-661a-4d9e-b002-8a725d39409d` |
| Event map Table (f1 = event id, f2 = Notion page id) | `01KEH005N86DYJF1J9A0C8WY9Y` |

**This Zap uses Nasri's Notion connection on purpose**, not the shared one named in `CLAUDE.md`. Nasri asked to keep it off Dennis's connection.

## Before a merge republishes this Zap

- **Clear the open draft.** The editor holds a draft called "Proposed fix" (`01a29745-c262-7c1a-8dbd-a148529c7cd6`). It holds the old code, without the fixes, and the publisher refuses any Zap with an open draft.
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
- Bookings that were logged twice before the fix have two rows in the event map Table. An edit updates whichever page the lookup returns first, and the run fails if that page is in the Notion trash.

## Verified cases

Run on 2026-12-23 against the real handler with Zapier's calls stubbed, so nothing was written. The Table results were shaped like real runs `01a29db2-7f60-7739-b9f1-bdf4764aee48` (no match) and `01a29fa6-7faa-7a91-98a0-6bdc7ecf7f26` (match).

| Case | Result |
| --- | --- |
| New setup session | Page in Setup Calls, Table row stored |
| Setup session edited | Existing page updated, no new page, no Call Status sent |
| New discovery call | Page in Nasri External Discovery Calls DB, Table row stored |
| Discovery call edited | Existing page updated, no new page |
| Discovery database has no default template | Page created without one |
| Table row with no page id | Throws |
| Not a Cal.com event, no event id, or empty payload | Skipped |

**The Notion update has not run for real yet.** Its fields were checked against the action's own schema for a Setup Calls page.

## History

- **2026-12-21:** v1, then v2, published from the Zapier editor.
- **2026-12-23:** added to this repo with two fixes. In v2 the already-logged check looked for a field Table results don't have, so every change to a booking created another page (four bookings in two days). It also looked for discovery calls by the booking page's address, which isn't in the event, so they would have gone to Setup Calls.
