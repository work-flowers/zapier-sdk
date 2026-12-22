# Google Workspace user suspended → offboarding

Durable port of the classic Zap **"Deactivate User Accounts"**, and the
offboarding counterpart of [`gws-new-user-provisioning`](../gws-new-user-provisioning/).
Suspending someone in Google Workspace is the offboarding signal. This workflow then:

1. **Finds their active row** in the "Internal User IDs" Zapier Table
   (`01JM3J9SG5X6S8GBSSC8AS28AT`), by lowercased Email with `Active` true. This
   is free. No active row means the person isn't tracked or was already
   offboarded, so the run stops there.
2. **Deactivates them in Harvest** when the row has a Harvest User ID
   (`PATCH /v2/users/{id}` with `is_active: false`, through the Harvest
   connection). A refusal or a missing user doesn't fail the run: it goes on the
   task as an unticked item with Harvest's message.
3. **Removes them from the `work-flowers` GitHub org** when the row has a GitHub
   Username. `DELETE /orgs/work-flowers/memberships/{username}` removes a member
   or cancels a pending invitation; if they are neither, it removes them as an
   outside collaborator. A refusal, or a username on neither list, goes on the
   task as an unticked item. Removal also deletes their private forks of our
   private repos.
4. **Creates one Notion task** for Dennis in Tasks (default template applied),
   with a to-do per account. Google Workspace, a successful Harvest
   deactivation and a successful GitHub removal are ticked. The rest are left to do by hand:
   - Slack, Notion, Zapier, Lovable, Supercut and Cal.com, when the row has
     that system's id (the last three come from free member-list polls in
     [`internal-user-ids-to-table-and-notion`](../internal-user-ids-to-table-and-notion/),
     `ID_CHECK` in `workflow.ts`);
   - a fixed list checked on every offboarding (`ALWAYS_CHECK`): 1Password and
     Claude, which every team member has, plus Bullet.so, BetterContact and
     Scheduled.so, whose members nothing records.
5. **Marks the Table row inactive** (`Active` false, plus a timestamp), which is
   also what stops a later edit to the suspended user from offboarding them twice.
6. **DMs Dennis on Slack** with what was automated, what is left, and the task link.

The classic Zap made one task per app. Dennis asked (2026-12-21) for a single
task with a checkbox per account, and for any deactivation that can be
automated to be automated. Linear was dropped: work.flowers no longer uses it.

**Trigger:** Google Workspace Admin *Updated User* (polling, free, no settings),
on the `Google Workspace Admin dennis@work.flowers` connection
(`02a62089-aec4-80bd-859f-f24f89b65429`).

```mermaid
flowchart TD
    T[Google Workspace Admin<br/>user updated] --> E{empty payload?}
    E -- yes --> S0([skip])
    E -- no --> M{primaryEmail?}
    M -- no --> X([throw: unrecognized payload])
    M -- yes --> SU{suspended?}
    SU -- no --> S1([skip, free])
    SU -- yes --> F[find active Internal User IDs row<br/>free Table read]
    F -- none --> S2([skip, free:<br/>untracked or already offboarded])
    F -- found --> H{Harvest User ID?}
    H -- yes --> HP[PATCH Harvest user is_active=false]
    H -- no --> G
    HP --> G{GitHub Username?}
    G -- yes --> GD[DELETE org membership,<br/>else outside collaborator]
    G -- no --> N
    GD --> N[one Notion task for Dennis<br/>default template + checklist]
    N --> R[Table row: Active=false + timestamp<br/>free]
    R --> D[Slack DM to Dennis<br/>with the task link]
```

## Which accounts are automated

Checked 2026-12-21 (GitHub 2026-12-22). None of the manual ones has an API we can use on our plans.

| Account | Automated? | Why |
| --- | --- | --- |
| Google Workspace | ✅ (the trigger) | Suspension is the event |
| Harvest | ✅ | Harvest API v2 `PATCH /users/{id}` |
| GitHub | ✅, only when the row has a username | Organization members API |
| Slack | ❌ checkbox | Deactivation needs SCIM (Business+ or Enterprise Grid) or `admin.users.remove` (Enterprise Grid) |
| Notion | ❌ checkbox | Removing a member needs SCIM, Enterprise plan only |
| Zapier | ❌ checkbox | No member-removal action; SCIM needs SSO provisioning |
| 1Password | ❌ checkbox | Suspension by API needs the SCIM bridge |
| Claude | ❌ checkbox | Team plan has no member-removal API; the Admin API is Enterprise only |
| Lovable, Supercut, Cal.com | ❌ checkbox, only when the row has an id | No member-removal API on our setup (Dennis, 2026-12-21); ids recorded since 2026-12-21 |
| Bullet.so, BetterContact, Scheduled.so | ❌ checkbox, always | No member-removal API (Dennis, 2026-12-21) |

The fixed list came from Dennis and from the Notion **Subscriptions** database
(`23791b07-11ac-8190-8c69-000ba7ab0948`) on 2026-12-21: Lovable is the one
team-wide subscription there that wasn't already covered. Lovable, Supercut
and Cal.com moved from the fixed list to `ID_CHECK` once their ids were
recorded (2026-12-21). Subscriptions used
only by Dennis (Apollo, Canva, Descript, Gamma, Smartlead, Xero, SimplePay
and others) are left off. When a team-wide tool is added or dropped, change
`ALWAYS_CHECK`.

Signing in with Google to Slack, Notion and Claude stops working once the
Google account is suspended, but existing sessions stay open until the account
is removed, so the checkboxes still matter.

## Cost

**Runs:** one per update to any Google Workspace user. Almost all of them skip
for free on the `suspended` check. Offboardings are rare (a few a year).

| Path | Tasks |
|---|---|
| Skip: empty, not suspended, or no active Table row | 0 |
| Offboarding with a Harvest id: Harvest PATCH, task create, checklist, Slack DM | 4 |
| …without a Harvest id | 3 |
| …with a GitHub username | 1 more (a 404 on the first list is a failed call, so free) |

Table reads and writes are free.

## Open question: does a suspension re-fire for a user the trigger has seen?

The trigger item has no `updated` timestamp, only `etag`. Zapier's durable
polling dedupe re-fires a known id once per new `updated` value (CLAUDE.md,
bug W6ZE93-VMEWP). If it keys this trigger on `id` alone, a user it has already
delivered would never fire again, and suspending them would do nothing.
**Untested**, because testing means changing a real user. A safe check after
publishing: make a harmless edit to a user twice (for example toggle *Include
in global address list* off and back on) and confirm two runs appear, each
skipped as `not-suspended`. Never suspend a real user to test this.

## Notes

- **GitHub Username comes from Notion People**, where each person enters their
  own; [`notion-people-github-username-to-org-invite`](../notion-people-github-username-to-org-invite/)
  copies it to the Table. GitHub's member lists hold no email to match on. [`github-org-access-check`](../github-org-access-check/)
  sends a Slack DM when someone gets access and no active row has their username.
  A row without one gets no GitHub line on the checklist.
- Reactivating a user does nothing here, and re-suspending them later is
  skipped because their row is already inactive. Set `Active` back to true on
  the row if they really do need offboarding again. (A newly created Google
  account does get `Active` set, by
  [`gws-new-user-provisioning`](../gws-new-user-provisioning/).)
- Nothing else watches Tasks for new items (checked 2026-12-21: no Zap in this
  repo or Worker in notion-workers triggers on it), so the task costs nothing
  downstream. Notion database automations on Tasks can't be listed from here.
- The classic Zap's Linear branch (`f5`) is gone, and the Table's Linear column
  is ignored.
