# Video editor

A 360 camera video editor that automates most of the editing: it reviews footage, marks interesting moments, and asks the user which ones to keep.

## Running and checking

- Needs Node 22.18 or newer. Run `npm install` once.
- Start the app: `npm start`, then open http://127.0.0.1:4360. `PORT` picks another port.
- Run all checks (types, lint, tests, browser test): `npm run check`. GitHub Actions runs the same command on every pull request. The browser test needs `npx playwright install chromium` once.
- Tests go through the interface between the browser page and the local app, with tiny generated files. Never commit real footage or frames from it; this repository is public.
- Recordings are only ever opened for reading.

## Agent skills

### Issue tracker

Issues and specs live in this repo's GitHub Issues. See `docs/agents/issue-tracker.md`.

### Triage labels

The five default triage labels, unchanged. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

### Software factory

Agents build `ready-for-agent` tickets in GitHub Actions. See `docs/agents/software-factory.md`. Ask the owner before adding or changing a workflow.
