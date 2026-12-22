# GitHub username in Notion People → org invite

Team members enter their own GitHub username in the **GitHub Username** property
of Notion's native **People** database. This Zap saves it on their row in the
"Internal User IDs" Zapier Table (`01JM3J9SG5X6S8GBSSC8AS28AT`) and invites them
to the `work-flowers` GitHub org and its **workFlowers team**, which carries the
repo access. Nobody types into the Table.

The Table's username is what [`gws-suspended-user-offboarding`](../gws-suspended-user-offboarding/)
uses to remove people, and what [`github-org-access-check`](../github-org-access-check/) checks.

**Trigger:** API by Zapier *New Item From API*, every 15 minutes and free. It
queries People for rows with a GitHub Username and fires for each new
person + username pair. Notion's own *Updated Properties in Data Source Item*
trigger can be set up on People but never fires there (see `zap.json`).

```mermaid
flowchart TD
    T[new GitHub Username in<br/>Notion People, 15-min poll] --> E{empty payload?}
    E -- yes --> S0([skip])
    E -- no --> W[wait 2 min, then<br/>re-read the page]
    W --> C{username there?}
    C -- cleared --> S1([skip: the Table keeps it])
    C -- yes --> R[find their Table row, free]
    R -- same username --> S2([skip])
    R -- no row or inactive --> DM
    R -- new username --> G{real, unused<br/>GitHub account?}
    G -- no --> DM[Slack DM: not invited, and why]
    G -- yes --> M{memberships}
    M -- old username is<br/>still a member --> DM
    M -- already a member<br/>or invited --> REC([save on the row only])
    M -- old username only<br/>has an invite --> X[cancel that invite] --> SAVE
    M -- neither --> SAVE[save on the row]
    SAVE --> I[invite to the org + team]
    I -- refused --> DM
    I -- sent --> OK[Slack DM: invited]
```

## Who can trigger an invite

Notion lets members edit their own People profile, and workspace owners edit
anyone's. People also contains guests (clients) and deactivated users. So an
invite needs an **active** row in the Table, which only exists for people with a
live work.flowers Google account, and every invite sends a Slack DM.

The row is matched on the People page id, then the Notion user id, then the
account email, none of which the person can edit.

## What each case does

| Case | Result |
| --- | --- |
| Half-typed name | The 2-minute wait means the finished value is used |
| `@name` or a profile URL | Accepted; the Table gets GitHub's own spelling |
| Typo, no such account, or an organization | Nothing saved, DM |
| Typo that is a real stranger, corrected later | The stranger's pending invite is cancelled, the right account is invited |
| Changed after they joined | Nothing changes, DM: swapping a live account is done by hand |
| Renamed on GitHub, then updated in Notion | Saved only: the new name is already a member |
| Cleared | Nothing fires. The Table keeps the username, because offboarding needs it |
| Already a member or invited | Saved only. Memberships are never written, so an admin can't be demoted |
| Same username on another person's row | Nothing saved, DM |
| GitHub refuses the invite (seats, rate limit, permissions) | Username saved, DM with GitHub's message; send it from GitHub |

- **Invites expire after 7 days.** Entering the same username again doesn't
  resend one, because it is already on the row. Resend it from
  [the org's People page](https://github.com/orgs/work-flowers/people).
- **The token expires.** Runs then fail with an error alert until it is renewed
  in the "GitHub work-flowers" connection. Offboarding uses the same one.
- **Backfill:** the usernames already in the Table were copied into People on
  2026-12-22, before this Zap existed. The first poll only records what is there,
  and a username already on the row is skipped anyway, so no invites were sent.
- **Going back to a username entered before doesn't fire**, because the poll
  remembers each pair. Update the Table and send that invite by hand.

## Cost

Expected runs: a few a year, one per joiner or correction. An invite costs 4
tasks: the page read, the account lookup, the invite and the Slack DM. (GitHub
answers a membership check on a non-member with 404, a failed call, so it's
free.) Correcting a mistyped name that was invited adds 2. A username already on
the row costs 1 (the page read). The polls, the wait and all Table calls are free.

## Tests

`npm install && npm test` covers page parsing, row matching, username cleaning,
the invite decision and the message wording.
