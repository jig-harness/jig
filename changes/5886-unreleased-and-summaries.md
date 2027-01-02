---
release:
  plugin: minor
  harness: minor
---

### Added

- Multi-product change notes accept `unreleased: <reason>` in front matter for changes that reach no product's users; `check.ts` fails on any note in a multi-product repository that sets neither `release:` nor `unreleased:`.
- `release.ts` picks up an optional first-release summary at `<notesDir>/summaries/<product>.md` for a product's first release, ignores files in that folder as change notes, and refuses to release while any `[[...]]` placeholder remains in the summary.
