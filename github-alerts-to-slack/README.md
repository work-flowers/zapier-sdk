# GitHub alerts to Slack

Posts to **#automation-alerts** (`C08HDR2RJ6Q`) for the few GitHub events in the
`work-flowers` repos that need attention. It replaces the GitHub Slack app's
subscription in that channel, which posted every successful workflow run too.
It posts by channel ID, so renaming the channel doesn't affect it.
The channel was called #zap-alerts until 2026-12-30, and code comments here and
in `whatsapp-slack-bridge` still use that name: changing them would republish
live Zaps for no gain, so update them with the next code change.

`workflow.ts` is published once per poll:

| Workflow | Polls | Alerts when |
| --- | --- | --- |
| `github-pr-opened-to-slack` | one search across the org | someone other than `denchiuten` opens a PR in any repo |
| `github-pr-merged-to-slack` | one GraphQL search across the org | someone other than `denchiuten` merges a PR in any repo, whoever opened it |
| `github-workflow-failed-to-slack` | `zapier-sdk` runs | a workflow run fails, times out or fails to start, whoever started it |
| `github-workflow-failed-notion-workers-to-slack` | `notion-workers` runs | same |
| `github-workflow-failed-zapier-durables-template-to-slack` | `zapier-durables-template` runs | same |
| `github-workflow-failed-synced-skills-to-slack` | `synced-skills` runs | same |

GitHub has no org-wide list of workflow runs, hence one poll per repo with
workflows. Those four were the only ones on 2026-12-30.

**Trigger:** API by Zapier *New Item From API*, every minute and free, on the
GitHub connection shared with [`github-org-access-check`](../github-org-access-check/).

```mermaid
flowchart LR
    O[PRs, all repos<br/>1-min poll] -->|not by denchiuten| W
    M[Merged PRs, all repos<br/>1-min poll] -->|not by denchiuten| W
    R[Workflow runs, 4 repos<br/>1-min poll] -->|failed, timed out,<br/>failed to start| W
    W{empty payload?} -- yes --> S([skip])
    W -- no --> K{known alert?}
    K -- no --> X([throw: unrecognized item])
    K -- yes --> P[Post to #automation-alerts<br/>1 task]
```

The conditions are in each trigger's `response_filter` in `zap.json`, not in the
code, so an event that doesn't qualify never starts a run.

## What does and doesn't alert

- **Bots count as someone else.** PRs opened by `github-actions[bot]` (skill
  refreshes, the monthly SDK bump) or `claude[bot]` alert. PRs that Claude opens
  under the `denchiuten` login don't.
- **A PR closed without merging doesn't alert.** Neither do cancelled or skipped runs.
- **A re-run that fails again alerts again**, with its attempt number.
- **Only new events fire.** Whatever the polls find when first published is treated as seen.
- **Private repos are covered.** The connection's fine-grained token needs
  repository access *All repositories*, with read-only *Actions* and *Pull requests*.
  A replacement token without them would silently drop private PRs from the results.
- **PR alerts only look back 2 days.** Otherwise an old PR that re-enters the
  results, through a new comment or a token that sees more repos, would alert as new.
- **The token expires**, and the polls stop when it does.

## Adding a condition or a repo

PR alerts pick up new repos by themselves. For failed runs in another repo, copy a
`github-workflow-failed-…` entry in `deployments[]`, set its ids to `null` and
`deploy.state` to `pending-create`, give it a new name, and change the repo in the
URL and the filter. For a new kind of event, write a filter that sets `alert`, and
add the wording to `alertText`. Each poll makes 60 GitHub calls an hour, against
limits of 5,000 an hour (REST and GraphQL each) and 30 a minute for search.

## Cost

1 task per alert, for the Slack post. Polls are free. In December 2026 the
conditions matched 8 PRs opened by others, no merges by others and 10 failed runs, so
expect about 20 tasks a month. The skip path costs nothing.

## Tests

`npm install && npm test` runs the real filters from `zap.json` through `jq` on
sample GitHub responses, and checks the wording, escaping and payload guards.
On 2026-12-30 all six polls were also run through the real connection.
