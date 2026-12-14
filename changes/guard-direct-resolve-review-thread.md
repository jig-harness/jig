---
release: patch
---

### Security

- Refused direct `gh api graphql` `resolveReviewThread` mutations in the
  [drive pass guard](../GLOSSARY.md#drive-pass-guard) during unattended drive
  passes so review-thread resolution goes through `resolve-thread.ts`, and
  recorded direct mutations outside the pre-tool hook and push verification
  before resolution as accepted risks in the
  [mechanism map](../plugin/MECHANISMS.md#where-the-boundary-rests-on-instructions).
  **Consumer action:** none.
