#!/usr/bin/env bash
# Picks the ticket the implementer builds next. Prints its number, or nothing when there is none.
# Usage: REPO=owner/name GH_TOKEN=... next-ticket.sh [ticket number]
# With a number, only that ticket is considered, and it is an error if it can't be built now.
set -euo pipefail

requested="${1:-}"
owner="${REPO%%/*}"

open_prs=$(gh api "repos/$REPO/pulls?state=open&per_page=100")
busy=$(jq -r --arg repo "$REPO" \
  '[.[] | select(.head.repo.full_name == $repo and (.head.ref | startswith("agent/ticket-"))) | "#\(.number)"] | join(" ")' \
  <<<"$open_prs")
if [[ -n "$busy" ]]; then
  echo "Waiting: the agent's pull request $busy is still open." >&2
  [[ -z "$requested" ]] && exit 0 || exit 1
fi

# A branch means the ticket was tried before. Delete the branch to allow another try.
tried=$(gh api "repos/$REPO/git/matching-refs/heads/agent/ticket-" | jq '[.[].ref | ltrimstr("refs/heads/agent/ticket-")]')

# Only the owner's tickets count: anyone can open an issue here and edit it after it is labelled.
tickets=$(gh api "repos/$REPO/issues?state=open&labels=ready-for-agent&sort=created&direction=asc&per_page=100" |
  jq -r --arg owner "$owner" --argjson tried "$tried" '
    sort_by(.number)[]
    | select(.pull_request == null and .user.login == $owner)
    | select((.sub_issues_summary.total // 0) == 0)
    | select((.issue_dependencies_summary.blocked_by // 0) == 0)
    | .number
    | select(tostring | IN($tried[]) | not)')

if [[ -n "$requested" ]]; then
  if ! grep -qx -- "$requested" <<<"$tickets"; then
    echo "Ticket $requested can't be built now. It must be open, labelled ready-for-agent, written by $owner, not blocked, and not tried before." >&2
    exit 1
  fi
  echo "$requested"
else
  head -n 1 <<<"$tickets"
fi
