# GitHub org access check

Tells Dennis when someone gets access to the `work-flowers` GitHub org and the
"Internal User IDs" Zapier Table (`01JM3J9SG5X6S8GBSSC8AS28AT`) doesn't have
their username on an active row. The username on the row is what
[`gws-suspended-user-offboarding`](../gws-suspended-user-offboarding/) uses to
remove them from GitHub, so a missing one would leave their access in place.

`workflow.ts` is published twice, once per GitHub list:

| Workflow | Polls |
| --- | --- |
| `github-org-member-access-check` | `GET /orgs/work-flowers/members` |
| `github-outside-collaborator-access-check` | `GET /orgs/work-flowers/outside_collaborators` |

**Trigger:** API by Zapier *New Item From API*, every minute and free, on the
"GitHub work-flowers" connection. Each poll's response filter adds `access`,
which tells the workflow which list the person is on.

```mermaid
flowchart TD
    M[New org member<br/>1-min poll] --> E
    C[New outside collaborator<br/>1-min poll] --> E{empty payload?}
    E -- yes --> S0([skip])
    E -- no --> L{username and list?}
    L -- no --> X([throw: unrecognized payload])
    L -- yes --> F[find the username in<br/>Internal User IDs, free]
    F -- active row --> OK([tracked, nothing to do])
    F -- inactive row --> D1[Slack DM: offboarded person<br/>has access]
    F -- no row --> D2[Slack DM: add the username<br/>in Notion People,<br/>or ignore if it's a client]
```

GitHub's lists hold no email address, so nothing can match a username to a
person automatically. Team members enter their own username in Notion
People, and [`notion-people-github-username-to-org-invite`](../notion-people-github-username-to-org-invite/)
copies it to the **GitHub Username** column (`f20`).

## Limits

- **Only new access fires.** People already on a list when the Zap is first
  published don't. The team members who had access then were entered by hand on 2026-12-22.
- **Leaving and coming back doesn't fire again**, because the poll remembers
  each username. Changing a username does fire.
- **Pending invitations aren't on either list.** The check happens once the
  person accepts. Offboarding does cancel a pending org invitation.
- **The token expires.** Both polls stop when it does, and automatic removal at
  offboarding fails onto the checklist. Renew it in the connection.

## Cost

Expected runs: a few a year, one per person given access. 0 tasks when they
are tracked, 1 task (the Slack DM) when they aren't. Polls and Table reads are free.

## Tests

`npm install && npm test` covers username cleaning, row matching and the wording.
