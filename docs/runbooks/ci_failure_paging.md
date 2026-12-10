# CI failure paging (`notify.yml`)

When the `sportsdesk-ops-ci` workflow fails, the desk Telegram chat gets one message naming the
failed jobs, the ref, the PR (if any) and a link to the run (#248).

## How it works

- `.github/workflows/notify.yml` runs on `workflow_run` of `sportsdesk-ops-ci`, `completed`, and only
  when the run concluded `failure`. Runs cancelled by the concurrency group, skipped, or green do
  not page.
- `workflow_run` always executes the workflow file and the checkout of the **default branch**. A PR
  or a feature branch cannot edit what runs there, so it cannot read the Telegram secrets. (A job
  inside `ci.yml` on a `pull_request` run executes the PR's own copy of `ci.yml`, which is why the
  old in-workflow `notify` job could be rewritten by any branch with write access.)
- The job runs in the `ci-notify` GitHub Environment, whose deployment branches are limited to
  `main`. The watched run's code is never checked out or executed.
- `scripts/ci/notify_failure.ts` reads `WATCHED_RUN_ID`, `WATCHED_RUN_URL`, `WATCHED_WORKFLOW`,
  `WATCHED_EVENT`, `WATCHED_BRANCH`, `WATCHED_ACTOR`, `PR_NUMBER` and `IS_FORK`, lists the failed
  jobs through `GET /repos/{repo}/actions/runs/{id}/jobs` with the job token (`actions: read`),
  looks up the PR's draft flag, and posts to Telegram. `NEEDS_JSON` (the old in-workflow input)
  still works when `WATCHED_RUN_ID` is unset.
- Skipped on purpose: draft PRs, and fork PRs (never paged; they never receive secrets either).
  If the jobs API cannot be reached the page still goes out, with the failed jobs shown as
  "unknown", because the run's `failure` conclusion is already known.
- Missing `TELEGRAM_BOT_TOKEN` or `TELEGRAM_CHAT_ID` anywhere else fails the notify job loudly.

## Who holds the secrets

| Secret                                     | Where it is read                                                                                 | Environment |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------ | ----------- |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`   | `notify.yml` `notify`, `ci.yml` `telegram-health`, `r2-staleness-alert.yml` `check-r2-freshness` | `ci-notify` |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | `r2-staleness-alert.yml` `check-r2-freshness`                                                    | `ci-notify` |

`telegram-health` and `check-r2-freshness` run on `schedule` (always the default branch). A manual
`workflow_dispatch` of either on a branch other than `main` is refused by the environment's branch
policy; dispatch them on `main`.

Until the environment secrets exist, a job that names `environment: ci-notify` falls back to the
repository-level secret of the same name, so the move can happen in any order.

## Self-test (after any change here)

Dispatch `sportsdesk-ops-ci` on a throwaway branch with `fail_on_purpose=true`. `market-index`
fails on purpose, the run concludes `failure`, `workflow_run` fires `notify.yml` from `main`, and
the desk chat should get a message listing `market-index`. `workflow_run` only starts the
workflow that exists on the default branch, so this cannot be exercised before the file is merged.
