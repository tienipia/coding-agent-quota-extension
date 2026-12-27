# Running CircleCI builds — design

Date: 2026-12-27

## Why

Builds run in about 20 projects of several organizations. Seeing what is running and
when it will be done should not need a browser tab.

## What

- Popup section `CircleCI`: one row per running workflow with project, branch, time
  left, expected end and usual duration.
- Panel item while something is running: time left for the next build to finish and the
  number of other running builds.
- The token is `circleci.token` in `config.json`. Without it nothing is shown.
- Not included: notifications, links to builds, finished or failed builds, workflows
  waiting for approval, a filter for own builds.

## Rules

- Shown are the projects that the owner of the token follows, whoever started the build.
- The estimate is the median of the last 10 successful runs, of the same branch if that
  has at least 3. Failed runs end early and would make it too short.
- `Rerun from failed` skips jobs that already passed, so its estimate is too long.
- An overdue build says by how much instead of counting down to zero.
- A failed refresh keeps the last builds and says why. A rejected token, or one of an account
  without organizations, shows `!`.

## Approaches

1. **API v2 with polling inside the extension (chosen).** Same pattern as the usage
   APIs, no additional software. One request per organization and minute when idle.
2. API v1.1 `recent-builds`: one request for everything, but it returns jobs instead of
   workflows, and CircleCI is asking users to move away from v1.
3. API v3: lists runs per project only, which means a request per project.
4. Estimating from single jobs and their dependencies: more precise, but needs several
   more requests per build. The checked projects have no approval steps, which are what
   would make the simple median wrong.
