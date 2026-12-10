## Rules must strict follow

- Naming: file and folder names must be kebab-case — full rule and exemptions in `docs/conventions.md`; consult it before creating or renaming any file/folder.

## Project docs

Fetch the doc when its trigger fires — each is the single source of truth for what it covers:

- `docs/conventions.md` — naming, dependency & script policy. Fetch before adding a dependency or a script.
- `docs/architecture.md` — module map, placement rules, dev/build/deploy pipeline, database wiring, known pitfalls. Fetch before any structural or infra change, or before creating files/folders under `src/`.
- `docs/adr/` — recorded architecture decisions. Fetch before changing a decision recorded there.

## Agent skills

### Issue tracker

Issues live as local markdown files under `.scratch/<feature>/` in this repo. See `docs/agents/issue-tracker.md`.

### Triage labels

The five default canonical triage labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`) are used as-is. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: root `GLOSSARY.md` + `docs/adr/`. See `docs/agents/domain.md`.
