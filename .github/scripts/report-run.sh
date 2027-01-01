#!/usr/bin/env bash
# Puts the agent's last steps and final message in the run's summary, because the action hides them.
# Also outputs how many pull requests the agent's branch has.
# Usage: REPO=owner/name BRANCH=... LOG=execution.json GH_TOKEN=... report-run.sh
set -euo pipefail

{
  echo "### Last steps"
  jq -r '[.. | objects | select(.type? == "tool_use")][-15:][]
    | "- \(.name): `\((.input.command // .input.skill // .input.description // .input.file_path // "") | gsub("[`\n]"; " ") | .[0:160])`"' "$LOG"
  echo
  echo "### Final message"
  jq -r '[.. | objects | select(.type? == "result")] | last | .result // "(none)"' "$LOG"
} | tee -a "$GITHUB_STEP_SUMMARY"

count=$(gh api "repos/$REPO/pulls?state=all&head=${REPO%%/*}:$BRANCH" --jq length)
echo "pull_requests=$count" >> "$GITHUB_OUTPUT"
