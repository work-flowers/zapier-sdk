# GitHub alerts to Slack

Posts to **#zap-alerts** (`C08HDR2RJ6Q`) for the few GitHub events in
`work-flowers/zapier-sdk` that need attention. It replaces the GitHub Slack
app's subscription in that channel, which posted every successful workflow run too.

`workflow.ts` is published once per condition:

| Workflow | Polls | Alerts when |
| --- | --- | --- |
| `github-pr-opened-to-slack` | `GET /repos/…/pulls` | someone other than `denchiuten` opens a PR |
| `github-pr-merged-to-slack` | `GET /repos/…/issues/events` | someone other than `denchiuten` merges a PR, whoever opened it |
| `github-workflow-failed-to-slack` | `GET /repos/…/actions/runs` | a workflow run fails, times out or fails to start, whoever started it |

**Trigger:** API by Zapier *New Item From API*, every minute and free, on the
GitHub connection shared with [`github-org-access-check`](../github-org-access-check/).

```mermaid
flowchart LR
    O[PRs<br/>1-min poll] -->|not by denchiuten| W
    M[Merge events<br/>1-min poll] -->|not by denchiuten| W
    R[Workflow runs<br/>1-min poll] -->|failed, timed out,<br/>failed to start| W
    W{empty payload?} -- yes --> S([skip])
    W -- no --> K{known alert?}
    K -- no --> X([throw: unrecognized item])
    K -- yes --> P[Post to #zap-alerts<br/>1 task]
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
- **Private repos can't be read.** The connection's token only sees public ones
  (`zapier-sdk`, `notion-workers`, `zapier-durables-template`, `website`, `notion-as-code`).
- **The token expires**, and the polls stop when it does.

## Adding a condition or a repo

Copy an entry in `deployments[]`, set its ids to `null` and `deploy.state` to
`pending-create`, and give it a new name. For another repo, change the URL and the
`repo` value in the filter. For a new kind of event, write a filter that sets
`alert`, and add the wording to `alertText`. Each poll makes 60 GitHub API calls an
hour, against a limit of 5,000 for the token.

## Cost

1 task per alert, for the Slack post. Polls are free. Over December 2026 the three
conditions matched 4 PRs opened, 0 merges and 10 failed runs, so expect 10 to 15
tasks a month. The skip path costs nothing.

## Tests

`npm install && npm test` runs the real filters from `zap.json` through `jq` on
sample GitHub responses, and checks the wording, escaping and payload guards.
On 2026-12-30 all three polls were also run through the real connection.
