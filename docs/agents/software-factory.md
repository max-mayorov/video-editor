# Software factory

Agents turn `ready-for-agent` tickets into pull requests. The owner reviews and merges every one.

| Service | Product |
| --- | --- |
| Ticket tracker, git host | GitHub |
| Orchestrator, runner | GitHub Actions |
| Observability platform | None: the Actions run pages are enough for now |
| Ticket source | None: the owner files tickets |

Runs use the owner's Claude subscription, through the repository secret `CLAUDE_CODE_OAUTH_TOKEN`.

## Implementer task

`.github/workflows/implement.yml`

- **Trigger:** the checks pass on `main` after a merge. It can also be started by hand from the Actions tab, with or without a ticket number.
- **Does:** picks the lowest-numbered ticket that is ready, builds it on `agent/ticket-<number>`, runs `npm run check`, and opens a draft PR.
- **If it stops early:** when there is no PR, the same run asks the agent once to finish. The run's summary shows its last steps and final message.
- **Triggers next:** the checks on that PR. Merging it starts the next run.
- **Human re-entry:** the owner reviews the PR. If the run ends without a PR, the ticket changes from `ready-for-agent` to `needs-info`, with a comment that says why.
- **No double work:** there is one run at a time, and none starts while an agent's PR is open. A ticket that already has an agent branch is skipped; delete the branch to try again.

A ticket is ready when it is open, labelled `ready-for-agent`, written by the owner, has no open blockers, and has no sub-issues.

## Rework task

`.github/workflows/respond.yml`

- **Trigger:** the owner writes `@claude` in a comment or review on a PR from this repository.
- **Does:** what the comment asks, and pushes to the PR's branch.
- **Triggers next:** the checks on the PR.
- **Human re-entry:** the owner reviews the PR again.
- **No double work:** there is one run at a time per PR.

## Brakes

- **Automated checks:** the `Checks` workflow, on every PR and on `main`.
- **Automated review:** Copilot reviews PRs. Our own automated review task is not built yet.
- **Human review:** every PR. Agents never merge.

This repository is public, so runs start only from the owner's actions, and agents get only the owner's tickets and comments. Agents can't change workflow files.
