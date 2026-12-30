# whatsapp-slack-bridge

Two-way bridge between WhatsApp Business and Slack: each WhatsApp contact gets
their own `#whatsapp-<name>` Slack channel, messages land there, and replies in
that channel go back to the customer on WhatsApp.

Three durables replacing three classic Zaps, sharing one [`shared.ts`](shared.ts):

| Deployment | Entry file | Trigger | Replaces |
| --- | --- | --- | --- |
| `whatsapp-message-to-slack` | [`workflow.inbound.ts`](workflow.inbound.ts) | WhatsApp `new_message` | "WhatsApp -> Slack" |
| `slack-reply-to-whatsapp` | [`workflow.outbound.ts`](workflow.outbound.ts) | Slack `anywhere_message` | "Slack Replies -> WhatsApp" |
| `whatsapp-message-status` | [`workflow.status.ts`](workflow.status.ts) | WhatsApp `message_status_updated` | "Message Delivery" |

Each deployment publishes its entry file as `workflow.ts` alongside `shared.ts`,
the same shape as [`internal-user-ids-to-table-and-notion`](../internal-user-ids-to-table-and-notion/).

> **✅ Live since 2026-07-29.** The three classic Zaps are off and all three
> durables are enabled with their triggers `active`. The live media validation
> is still outstanding — see [Cutover validation](#cutover-validation).

The classic **"Send Template Message"** Zap (`:whatsapp:` reaction → `reeng`
template) is **out of scope**, and nothing here points at it any more: a reply
typed after the window closes is [held and released](#replies-held-until-the-window-reopens)
instead. See [Known gaps](#known-gaps).

## Flow

```mermaid
flowchart TD
    subgraph inbound["whatsapp-message-to-slack"]
        WA["WhatsApp<br/>new_message"] --> UP["Upsert contact<br/>(race-safe, earliest ULID)"]
        UP --> OPT{"STOP /<br/>UNSUBSCRIBE?"}
        OPT -->|yes| FLAG["Opt-in off<br/>+ Opt-Out Date/Source"]
        OPT -->|no| CH
        FLAG --> CH{"Contact has a<br/>Slack channel?"}
        CH -->|no| MK["Create #whatsapp-slug<br/>(fallback: -last4)"]
        MK --> STORE["Store channel ID"]
        CH -->|yes| THR
        STORE --> THR{"Quoted a<br/>message?"}
        THR -->|yes| LOOKUP["Look up its Slack ts<br/>→ thread under it"]
        THR -->|no| POST
        LOOKUP --> POST["Post to Slack<br/>text or typed placeholder + file"]
        POST --> LOG["Log row<br/>Direction: inbound"]
        LOG --> UNS{"type ==<br/>unsupported?"}
        LOG --> HR{"Replies on hold<br/>for them?"}
        HR -->|"Yes, or any message"| REL["Send them, oldest first<br/>+ note in each thread"]
        HR -->|"Not now / STOP"| DROP["Drop them<br/>+ note in each thread"]
        UNS -->|yes| AR["Auto-reply on WhatsApp"]
        UNS -->|no| NLQ
        AR --> NLQ{"Notion Link<br/>already set?"}
        NLQ -->|no| NL["Link channel onto the<br/>Notion contact<br/>(see below)"]
    end

    subgraph outbound["slack-reply-to-whatsapp"]
        SL["Slack<br/>anywhere_message<br/>(whole workspace)"] --> G1{"Subtype / bot /<br/>whatsapp-* channel?"}
        G1 -->|"not ours"| X1["return — 0 tasks"]
        G1 -->|ours| G2{"Contact mapped<br/>to this channel?"}
        G2 -->|no| X2["return — 0 tasks"]
        G2 -->|yes| WIN{"Inbound within<br/>24 hours?"}
        G2 -->|"yes, text is 'cancel'<br/>and a reply is on hold"| CAN["Drop it, confirm in thread"]
        WIN -->|no| ELIG{"Team note, opted out,<br/>or a +1 number?"}
        ELIG -->|yes| WARN["Warn in thread:<br/>not sent"]
        ELIG -->|no| HOLD["Hold it (free Table row)"]
        HOLD --> ASK["Send the template:<br/>OK to continue? Yes / Not now<br/>(once per silence)"]
        ASK --> HN["Note in thread: on hold"]
        HN --> EXP["Still held after 7 days:<br/>drop it, note in thread"]
        WIN -->|yes| FILES{"Attachments?"}
        FILES -->|yes| PUB["Make each file public<br/>→ send as image/video/<br/>audio/document"]
        FILES -->|no| TXT["Send text"]
        PUB --> TXT2{"Caption carried<br/>the text?"}
        TXT2 -->|"no (audio)"| TXT
        TXT2 -->|yes| LOG2
        TXT --> LOG2["Log rows<br/>Direction: outbound<br/>+ Slack ts"]
    end

    subgraph status["whatsapp-message-status"]
        ST["WhatsApp<br/>message_status_updated"] --> ORG{"Sent from the<br/>Business app, and<br/>first update for it?"}
        ORG -->|yes| NOTE["Note in the contact's<br/>Slack channel<br/>(skipped if none)"]
        ORG -->|no| MONO["Monotonic status<br/>sent<delivered<read<failed"]
        MONO --> F{"failed?"}
        F -->|"yes, and it was<br/>the template"| HF["Drop what was on hold<br/>+ note in each thread"]
        HF --> ALERT
        F -->|yes| THREAD["Thread ❌ onto the<br/>Slack message that caused it"]
        THREAD --> ALERT["Also post to #automation-alerts"]
    end

    HOLD -.->|"Message Logs,<br/>Hold columns"| HR
    LOG2 -.->|"Message Ts makes<br/>this possible"| THREAD
    POST -.->|"Slack ts"| LOG
```

[`whatsapp-slack-bridge.html`](whatsapp-slack-bridge.html) is a standalone visual of the
same three lanes, built for the [Notion page](https://app.notion.com/p/af61ea89e5af43c5a818db5172865568)
in Zapier OS. It adds what the flowchart above can't carry — where each workflow bails
out and what that prevents, plus the message-log merge rules. Fully self-contained
(workFlowers wordmark, Inter and JetBrains Mono all embedded as data URIs, nothing
fetched at runtime), so it can be dropped straight onto a Notion page as an HTML
preview block, or opened on its own.

## Notion contact link (since 2026-11-24)

The first time a WhatsApp contact's channel is used, `whatsapp-message-to-slack`
finds their Notion **Contacts** page and sets its `WhatsApp Channel` URL property
to the channel (`https://slack.com/app_redirect?channel=<id>`, which works without
the workspace domain). It runs after the message is posted and logged, so it can
never delay or lose a message. Code: `linkNotionContact` in [`shared.ts`](shared.ts).

```mermaid
flowchart TD
    S["First inbound message<br/>(Notion Link empty)"] --> P{"Phone Table:<br/>one contact holds<br/>this number?"}
    P -->|yes| WP["Set WhatsApp Channel"]
    WP --> CP(["Cache: phone"])
    P -->|"no / several"| T{"Profile name has<br/>a usable word?"}
    T -->|no| DU
    T -->|yes| Q["Notion query: Name or<br/>Preferred Name contains a word<br/>(≤ 8, unlinked, most hits first)"]
    Q -->|none| DU
    Q --> J{"Jev: which candidate,<br/>or none?"}
    J -->|"none, or p < 0.5"| DU["DM Dennis: no match<br/>+ candidates"]
    DU --> CU(["Cache: unmatched"])
    J -->|"guess, p ≥ 0.5"| PD["Cache: pending"]
    PD --> AP["Slack Request Approval,<br/>DM to Dennis<br/>(run parks on a callback)"]
    AP -->|Link| WJ["Set WhatsApp Channel<br/>+ Primary Phone if empty<br/>+ phone Table row"]
    WJ --> CA(["Cache: approved"])
    AP -->|Reject| CD(["Cache: declined<br/>nothing written"])
    AP -->|"no click in 30 days"| CE(["Cache: expired<br/>nothing written"])
```

**Two tiers, cheapest first.**

1. **Phone.** [`[Table] Contact Phone → Notion Page`](https://tables.zapier.com/app/tables/t/01M86DA512K8BP18BFMGW6GSYZ)
   maps every Notion `Primary Phone` (digits only, E.164 without `+`) to its page.
   It's a free lookup, and Notion's own `phone_number` filter can't match across
   formats ("+65 9123 4567" vs WhatsApp's `6591234567`). It was backfilled from
   all 148 contacts with a phone on 2026-11-24, and
   [`contact-emails-to-zapier-table`](../contact-emails-to-zapier-table/#phone-index)
   keeps it in sync. A row typed without its country code ("0412 555 000")
   still matches by its last digits (`phoneRowMatches`). A number held by more
   than one contact is not guessed at, and falls through to tier 2. A phone
   match is linked straight away, with no notification.
2. **Name: Jev guesses, Dennis approves.** Most people who message us first
   have no phone in Notion, which is why tier 2 exists. One Notion query fetches
   up to 8 contacts whose `Name` or `Preferred Name` contains a word of the
   WhatsApp profile name. Contacts already linked to a different WhatsApp
   channel are left out. Jev answers one choice question over those candidates,
   with `none` as an option (see below).

**Nothing is written on Jev's say-so.** When Jev's pick reaches p ≥ 0.5, Slack's
**Request Approval** action DMs Dennis. The DM names the contact, Jev's
confidence and the other candidates, with **Link** and **Reject** buttons:

- **Link** sets `WhatsApp Channel`, fills `Primary Phone` only if it is empty
  (so future lookups hit tier 1), and indexes that number in the phone Table.
- **Reject** leaves Notion alone. To link someone else, set `WhatsApp Channel`
  on them by hand; the DM gives the URL.

With no guess, Dennis gets a plain DM listing the candidates, to link by hand.

**The approval runs like the one in
[`slack-thread-to-notion-discussion`](../slack-thread-to-notion-discussion/).** It
starts once with `createActionRun`, whose `callbackUrl` is a durable callback,
so the run parks at no cost until the click. `runAction` would poll for 180s,
throw, and re-post the request on each step retry. Slack expires an unanswered
request after 30 days, and the callback waits 31.

**Why not Zapier's Human in the Loop app,** which would have let Dennis edit the
contact URL before approving? It can't run from a durable. Its
`request_approval` attaches the review to the calling **classic** Zap's run, and
an SDK action run has none. Tried on 2026-11-24, it failed with
`Failed to create review request … Run ID must be a valid UUID`
(`/source/run_id`). Wiring it in would take a hand-built classic Zap in front of
it, outside this repo's PR pipeline.

**Nothing is ever posted in the WhatsApp channel.** A human reply there goes to
the customer, so every request and notice is a DM.

**Each contact is resolved once.** The outcome is cached on the WhatsApp contact
row, with the page in `Notion Contact Page ID`. `Notion Link` is one of:

- `phone`, `approved`: linked.
- `pending`: a request is open. It's set before the request goes out, so
  messages arriving meanwhile don't ask again.
- `declined`, `expired`: nothing was written.
- `unmatched`: Jev had no guess.

**To make the next inbound message try again, clear `Notion Link`.** A run that
fails while linking throws after the message has been delivered. Nothing is
cached then, so the next message retries. **A republish can orphan a parked
approval,** as it can in `slack-thread-to-notion-discussion`. If that happens,
its row stays `pending`: clear `Notion Link` and the next message asks again.

### The Jev question

This is the third Zap on Jev rather than AI by Zapier (see `CLAUDE.md`), chosen
because Dennis asked for it. It is one `choice` question per contact, via `sdk.fetch` with
the `typesafe` connection, as in the other two. The state is
`{ whatsapp: { profile_name, phone, first_message }, candidates: [...] }`, where
each candidate carries name, preferred/first/last name, job title, city, primary
email and primary phone.

| Option | Criterion (abridged; full text in `jevLinkQuestions`) |
| --- | --- |
| `c0`…`cN` | The sender is `candidates[i]`: the profile name is that contact's name or a recognisable form of it (first name alone, nickname, short/long form, initials + surname, word order, honorific), it fits clearly better than every other candidate, and nothing about the sender contradicts it. |
| `none` | Fits nobody; fits several about equally (a shared bare first name); or every fitting candidate is contradicted (different surname, a number from another country than the contact's phone or city, a first message naming someone else). |

### Verified cases (2026-11-24, jev-1.14.0)

Dry run over the 14 WhatsApp contacts that already had channels (no writes), then
live `run-durable` runs:

| Sender | Outcome | Right? |
| --- | --- | --- |
| 8 senders whose number is on a Notion contact, two of them typed with spaces or invisible direction marks around the number | Phone match, linked | ✅ exact number |
| 4 senders whose profile name is their phone number, or empty | No usable word: notice DM | ✅ nothing to go on |
| A two-word name, +92 number | 8 candidates sharing the first name; `none` 0.61: notice DM | ✅ that person isn't in the CRM |
| A one-word first name, +66 number | 1 candidate sharing it (no phone or city on file); `c0` 0.88: approval request | ✅ a person decides; Jev alone couldn't know |
| A team member's full name, fake +65 number (live harness) | 1 candidate (that team member, whose phone differs); `none`, split 0.50 / 0.50: notice DM | ✅ a different number on file is a real conflict |
| A contact's full name, fake +66 number (live harness) | 5 candidates; `c0` 0.95; row marked `pending`; approval DM sent; Dennis clicked **Reject**: row cached `declined`, the contact untouched | ✅ decline path end to end |
| Dennis, own number (live, real inbound entry) | Phone match, `WhatsApp Channel` written, row cached | ✅ |

**Not verified live:** an approval clicked **Link**. Testing it would have meant
writing a fake number onto a real contact. The write it performs
(`writeNotionLink`, plus the phone-Table row) is the same call the phone path
made live, but the first real approval is the one to check.

**Backfill:** the 8 existing channels with a phone match were linked on
2026-11-24. The other 6 (2 named, 4 nameless) resolve on their next
inbound message.

### Cost

Linking runs once per WhatsApp contact, not per message:

| Path | Tasks |
| --- | --- |
| Phone match | 1 (Notion write) |
| Guess, approved | 4 (query, Jev, approval request, write) |
| Guess, rejected or expired | 3 (query, Jev, approval request) |
| No guess | 3 (query, Jev, notice DM) |
| No candidates | 2 (query, notice DM) |
| No usable name word | 1 (notice DM) |

The parked wait for a click costs nothing. Jev also bills its own tokens, about
$0.0001 a call. At the current rate of a few new WhatsApp contacts a month, this
comes to well under 20 tasks a month. Every later message from an
already-resolved contact adds nothing: the check reads a field already loaded
with the contact row.

## Notes for messages sent from the WhatsApp Business app

Our number is shared between the API and the WhatsApp Business app, so someone
can message a contact from a phone without the bridge knowing. When that happens,
`whatsapp-message-status` posts a note in the contact's channel. WhatsApp's status
update has no message text and doesn't say who or which phone sent it, so the note
says neither:

> 📱 **A message was sent to this contact from the WhatsApp Business app.**
> Delivered Today at 10:30 AM. WhatsApp doesn't share the text, so open the app to read it.

**What it misses.** Tested 2026-12-24, one or two messages per case:

| Sent from | 24-hour window | Note? |
| --- | --- | --- |
| Business app | Open | Yes, about 30 seconds after delivery |
| Business app | Closed | Usually none: WhatsApp sends no update. Sometimes only `read` fires, so the note comes late and says the send time is unknown |
| Beeper | Either | Never: WhatsApp sends no update |
| Slack, or anything else using the API | Either | None, by design |

So a missing note doesn't mean nobody replied.

**Telling app sends from API sends.** `messageOrigin` in
[`workflow.status.ts`](workflow.status.ts) reads two undocumented differences: API
sends carry `pricing` and a phone number inside the message id, while app sends
carry no `pricing` and a WhatsApp user id (`SG.…`). A note needs both to agree. If
they disagree on a message nothing else has logged, the run logs it and then
**fails on purpose**: that means Meta changed one of them, and the check needs
another look.

**One note per message.** `delivered` and `read` can both fire, within a second of
each other, and either can repeat. The first run to log the message id owns the
note. It waits 30 seconds and re-reads the log, so concurrent runs settle on the
oldest row and a send the bridge logs late is still recognised.

**Why it lives in the status Zap.** That Zap already gets these updates and
creates the log row that decides which one was first. A second Zap on the same
trigger would race it for that row. The failure path is untouched.

**Contacts with no Slack channel get no note,** and no channel is created. The next
message they send us creates it.

**Cost:** 1 task per note (the Slack post). Everything else uses Zapier Tables and
waits, which are free, so skipped updates cost nothing. The log holds about 9
messages in app form from September to 24 December 2026, tests included, so expect a
few tasks a month, and more as the app gets used on more phones.

**Tests:** `node --experimental-strip-types --test status.test.mjs`. A replay of all
28 status updates from 29 October to 24 December 2026 gave 3 notes, one for each
app-sent message, and none for the 12 sent through the API. The one of those that
failed still raised its usual alert.

## Replies held until the window reopens

WhatsApp only takes a normal message within 24 hours of the customer's last one.
Outside that, only an approved template gets through. So a reply typed in Slack
too late is **held**, and the customer is automatically sent the
`continue_conversation` template:

> Hi, it's the workFlowers team. We have a message for you about our recent
> conversation. Is it OK to continue here? **[Yes] [Not now]**

| What happens next | The held reply |
| --- | --- |
| They tap **Yes**, or send any ordinary message | Sent, oldest first, then confirmed in its Slack thread |
| They tap **Not now**, or type just that or "no" | Dropped, with a note |
| They send STOP | Dropped, with a note |
| They tap some other template's button, or react with an emoji | Stays on hold |
| Someone replies `cancel` in its Slack thread | Dropped, and "cancel" isn't sent |
| WhatsApp can't deliver the template | Dropped, with WhatsApp's reason |
| Nothing for 7 days | Dropped, with a note |

Code: `holdReply`, `releaseHeldReplies` and `dropHeldReplies` in
[`shared.ts`](shared.ts).

**Never held, only warned about:**

- **A message that tags a teammate, a group or @here.** It reads as an internal
  note, and a release would send it to the customer hours later. An internal note
  *without* a tag still goes out, as it always has inside the window.
- **Anyone who has sent STOP.**
- **+1 numbers.** Meta doesn't deliver Marketing templates to US numbers. Canada
  shares the prefix and is caught too.

**One question per silence.** While a question is unanswered, further replies queue
behind it. "Unanswered" means sent in the last 7 days, not failed, and nothing heard
from them since.

**Editing or deleting the Slack message doesn't change what is held.** Files are
fetched, and made public, only when the reply goes out, so deleting the file in
Slack before then makes that part fail.

**Races.** There are no locks in a durable, so each side writes, waits 15 seconds
and re-reads. A hold re-checks the window, in case the customer wrote in meanwhile,
and only the oldest of several simultaneous holds asks. A release writes its message
id to `Hold Claimed By`, and only the run whose id is still there sends.

**Where it's stored.** In the `Hold …` columns of the message log Table, on a row
whose `Message ID` is `held:<channel>:<slack ts>`. Zapier refused
to create a separate Table (`limits:too_many_tables`). `Message Ts` stays empty on these rows, so
thread lookups don't mistake one for a sent message. `Hold Status` is `held`,
`sending`, `sent`, `cancelled`, `declined`, `opted_out`, `expired` or `failed`. A row
stuck on `sending` means a run died mid-send: check WhatsApp before resending.

**Expiry.** The run that held the reply parks for 7 days. If that run is lost, a
release still refuses anything older.

**Cost:** about 5 tasks for a held reply that goes out (template, on-hold note, their
reply posted to Slack, the send, the confirmation), against 1 for the old warning.
A reply that is only warned about is still 1. Holding, waiting and checking are
free, and an inbound message with nothing on hold costs nothing extra. Two replies
were blocked by the window in December 2026 up to the 24th, so expect around 10 to
15 tasks a month. Meta also charges for each delivered template, at its Marketing
rate for the customer's country.

**Category.** Meta reclassified the template from Utility to Marketing at approval
(2026-12-24). Meta can withhold Marketing messages from people who get many of them,
which arrives as a failure and drops the hold. The bridge doesn't check
`WhatsApp Marketing Opt-In`, which is off by default and was never collected for
most contacts. It checks for an opt-out instead.

**Verified live (2026-12-24):** the template sends through `sdk.fetch`, and a Yes tap
reaches the inbound trigger as type `button`. The `Hold …` columns read and write by
name, and were readable in under a second.
**Verified live (2026-12-25):** a tap opens the window as a typed reply does. An
ordinary message was `delivered`, as a free service message, 22 hours after a Yes tap
and 24 hours 20 minutes after that number's last typed message (one test).
**Not verified live:** the whole hold-and-release path end to end.

**Tests:** `node --experimental-strip-types --test hold.test.mjs` runs the three real
handlers against in-memory Tables.

## What changed from the classic Zaps

Ranked by what it cost in production, all evidenced from the live Tables.

**1. 36 of 42 contacts could never receive a message.** The classic Zap only
created a Slack channel when the contact record was *brand new* (its path
stopped on `_zap_data_was_found`), so anyone predating the one-channel-per-contact
model has no channel and the post went to `channel: ""`. Now the channel is
ensured on every inbound message whenever it's missing. Dormant contacts stay
dormant — nothing is backfilled — but one messaging again gets a channel
automatically.

**2. A new contact's first message was lost.** Channel creation and message
posting were *sibling paths* running concurrently; the posting path re-read the
contact record hoping to find a channel ID the other path was still writing.
Now it's sequential, and the re-read step is gone entirely.

**3. Concurrent find-or-create duplicated contacts.** 42 rows for 34 distinct
phones. `6591520097` acquired **five rows inside 0.54 seconds** when a burst of
messages each created its own. Now race-safe: create, re-read, converge on the
earliest ULID, delete only the duplicates this run created.

**4. Outbound rows keyed on a field that doesn't exist.** The log step looked up
`Message ID` = `gives[…].id` but *wrote* `messages[]id`. The send action returns
`messages[].id`, so the lookup ran with an empty value. Both now come from one
`sentMessageId()` helper.

**5. Every public Slack message outside a `whatsapp-*` channel raised a Zap
error.** The trigger is workspace-wide and the following Find Record had
success-on-miss off. A durable discards those with a `return` — no error, and no
task, because a run that performs no app action bills nothing.

**6. Status could regress.** WhatsApp doesn't guarantee webhook ordering and the
classic Zap overwrote unconditionally, so a late `delivered` clobbered a `read`.
Now monotonic, with `failed` terminal.

**7. `WhatsApp Username` received the sender's own phone number.** The classic
Zap wrote `from` into it, which is why four contacts have their phone number as
their username. The trigger *does* carry a real `contact_name` — it's what named
`#whatsapp-nasri-nasir`. Now the profile name goes to `WhatsApp Username` and its
first token to `First Name`, which no Zap had ever written.

**8. Opt-out destroyed consent provenance.** It overwrote `Marketing Opt-In Date`
with the opt-*out* time and `Opt-In Source` with "WhatsApp Opt-Out Request" —
deleting exactly the record needed to prove consent. Now written to dedicated
`Opt-Out Date` / `Opt-Out Source` columns, matched on word boundaries rather than
`icontains` (so "I don't want to unsubscribe" no longer opts someone out), and
announced in the contact's channel instead of flipping a flag silently.

**9. Media was lossy in both directions.** Inbound coalesced only `text.body` and
`image.caption`, so documents, voice notes, video and location all arrived as the
literal string "No Text" with no file. Outbound handled PDFs and images only —
anything else matched "File Attached", hit neither sub-path and was dropped; the
PDF test used `ireversecontains "pdf"`, true for `p`, `pd` and the empty string;
and only the first attachment was ever sent. Now every media type gets a typed
placeholder and its file inbound, and outbound maps mimetype → WhatsApp media
type with `document` as the fallback, across **all** attachments, setting the
`filename` the classic Zap never set.

**10. Nobody found out when a message failed.** A failure posted a bare message
ID to #automation-alerts. It now threads onto the Slack message that caused it — which
required storing the Slack `ts` on outbound rows, something the classic Zap never
did (13 of 89 rows had one). #automation-alerts is kept as a backstop and says plainly
when the sender couldn't be reached in-channel.

**11. Nothing knew about the 24-hour window.** A reply outside it "succeeded" at
Zapier and failed at Meta. Now checked before sending, and held if the window is
closed.

**12. A reply from anyone not in the User IDs Table errored the whole Zap.** That
lookup had success-on-miss off. The reply now just goes unsigned.

**13. Opaque config.** The business phone number and the auto-reply text lived in
Zapier "Component variables", invisible to review. Both are now constants in
[`shared.ts`](shared.ts).

### Checked and *not* a problem

Worth recording so nobody re-investigates: the `Created` column is clean on all
89 rows despite three different input formats going in (epoch seconds,
`zap_meta_human_now`, ISO); `From`/`To` were semantically consistent between
inbound and status rows; channel-name slugification genuinely worked; and the 10
`failed` rows were all test sends to Dennis's own number, not real customers.

## Testing

Verified by `run-durable` against real connections with synthetic payloads, plus
Table read-back. **No live customer was messaged.** Full list in
[`zap.json`](zap.json) → `testing`. Highlights:

- Inbound text posted into `#whatsapp-dennis` and logged a complete row,
  including the `Message Ts` the classic Zap usually omitted.
- A `failed` status threaded onto the originating Slack message
  (`notifiedInChannel: true`) *and* posted to #automation-alerts.
- A following `delivered` left the status at `failed` (monotonicity), and left
  `Created` and `Body` untouched (fill-only).
- An outbound run in a non-WhatsApp channel returned `skipped` having performed
  **zero app actions**.
- An outbound run with a closed window skipped the send and warned in-channel.

**Not yet verified**, and the reason each is left:

- **A real WhatsApp send** — blocked by the 24-hour window being genuinely
  closed for the only safe recipient, which is itself the correct behaviour.
- **Inbound media field names** — the highest-risk gap. Only `image.file` is
  proven, from the classic Zap's own mapping. `document.file` / `audio.file` /
  `video.file` are read defensively through several key spellings, but no real
  payload has been seen.
- **Channel creation for a new contact**, including the collision fallback.
- **The `unsupported` auto-reply.**

## Cutover

**Done 2026-07-29.** The classic "WhatsApp -> Slack", "Slack Replies -> WhatsApp"
and "Message Delivery" Zaps were turned off, then all three durables enabled and
verified at `triggers[0].status: "active"` with `error: null`.

Two things worth keeping from how it went:

- `enable-workflow` re-claimed each trigger with no republish, as pre-verified on
  `whatsapp-message-status` before parking. Disabling leaves the trigger *bound*
  but `released`.
- **Always re-read with `get-workflow` after enabling.** `enabled: true`
  alongside a `released` trigger is the silent never-fires state, and nothing
  else surfaces it.

There was **nothing to repoint** — unlike several other Zaps here, all three
triggers are Zapier-managed app triggers. The `hooks.zapier.com/hooks/standard/…`
URLs under `triggers[0].details.webhook_url` are the REST-hook subscription
endpoints Zapier registers with Meta and Slack itself, not catch URLs for an
external system.

The classic "Send Template Message" Zap was deliberately left **on**.

### Cutover validation

**⚠️ Still outstanding.** Until these have run, the inbound media field names are
unverified in production.

Three WhatsApp messages from a real handset, which together cover everything
`run-durable` could not:

| Send | Confirms |
| --- | --- |
| A **text** message | The real trigger fires; the message posts; the log row is complete |
| A **voice note** | `audio.file` field name — the riskiest guess in the code. Expect "🎤 Voice note" plus playable audio in Slack |
| A **PDF** with a caption | `document.file` and `document.filename`. Expect "📄 <name>" plus the file |

Then reply in the channel — within 24 hours of those messages, so the window is
open — with text, and separately with an image and a non-image file, to confirm
the send path, the `filename`, and multi-attachment handling.

If a media message shows a typed placeholder but *no file*, the field-name guess
was wrong for that type: read the run's raw input with `get-workflow-run` and
correct `inboundFileUrl()` in [`shared.ts`](shared.ts).

## Known gaps

- **The Slack trigger is still workspace-wide.** `anywhere_message` accepts no
  channel filter, so every public message still transits Zapier. The cost and
  error problems are solved; the privacy one isn't. The upgrade path is a small
  Slack app subscribed to `message.channels`, which Slack delivers only for
  channels the bot is **in** — and the bot is only in `whatsapp-*` channels — so
  it scales to an unbounded number of channels. Deliberately not built: a second
  moving part for a problem the early return already solves.
- **`ae:395232` is load-bearing and account-private.** Outbound file replies
  depend on the "Make File Public (Custom Action)" Slack custom action, which
  isn't in Slack's public catalog. Deleting it breaks every file reply with no
  warning from here. A consequence inherited from the classic Zap: a file
  replied from Slack stays publicly reachable at an unguessable URL
  indefinitely. The sibling `ae:395244` (Revoke Public URL) is deliberately not
  called, since Meta may re-fetch media on re-delivery.
- **The template Zap is untouched and still live.** It reads `WhatsApp
  Username`, so it *improves* for free once this migration starts writing the
  real profile name there — it will greet people by name instead of by phone
  number, and pointing it at `First Name` later is a one-field change. But it
  still sends a **MARKETING**-category template (confirmed via
  `get_approved_templates`) without checking `WhatsApp Marketing Opt-In`, and 4
  of the 6 contacts with a Slack channel are opted out. This migration does not
  change that exposure.
- **The contact Table has two `Opt-Out Date` and two `Opt-Out Source` columns**
  (f15/f16 and f17/f18). By name, a write lands in the first pair and a read comes
  from the second, so a recorded opt-out read back as empty. `hasOptedOut()` reads
  both by field id. No contact had an opt-out on record when this was found
  (2026-12-24). Deleting the empty f17/f18 pair by hand would remove the trap.
- **Slack mrkdwn is flattened, not translated.** Slack's raw `text` wraps every
  link as `<url|label>` and HTML-escapes `& < >`, which WhatsApp showed verbatim
  and unclickable. `slackToWhatsAppText()` in [`shared.ts`](shared.ts) unwraps
  links to the bare URL (or `label (url)` for a named link), turns mentions into
  `@name`/`#channel`, and unescapes entities. User mentions without a cached
  name become `@someone`, since resolving them would cost a Slack lookup.
  Bold/italic/strike/code markers are the same in both and pass through.
- **Opt-out blocks proactive sends only**, never a reply inside the service
  window — a customer messaging us is consent to reply. Since these three
  workflows do no outbound marketing, the flag is recorded and surfaced in Slack
  rather than enforced in them.
- **8 duplicate contact rows are left in place** by design. The upsert picks the
  earliest ULID so the choice is deterministic, and heals the winner's empty
  fields from live trigger data on next contact.
- **Two phone numbers can't be repaired.** `85109301` (no country code) and
  `65977623461` (likely a typo). A send to either would fail; neither has a
  Slack channel, so both are unreachable anyway.
- **Double channel-name collision needs a human.** If both `whatsapp-<slug>` and
  `whatsapp-<slug>-<last4>` are taken, the run posts to #automation-alerts naming both
  attempts rather than dropping the message silently. It doesn't search Slack for
  the existing channel, which would mean depending on a second account-private
  custom action.
