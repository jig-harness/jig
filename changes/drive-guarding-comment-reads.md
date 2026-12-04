---
release: patch
---

### Fixed

- A drive's reads of a pull request's conversation that guard a write (the drive ledger's listing, which a ledger write, the round-boundary takeover check, `drives.ts` stop and doctor and fleet health read; the re-arm read of a person's answers; the summary-findings marker check before a post) now ask each page with the ETag kept from its last reading instead of reading the whole listing unconditionally. A conversation nobody changed costs `304 Not Modified` answers, which GitHub does not charge against the REST core limit, so several drives on one account no longer spend its hourly window to zero. These reads still never take an evaluation's shared reading: each walks the pages itself, finds a page added after the last one, and reads the whole listing again when a page fails or a `304` has no kept page. A listing whose path names its repository is now kept under that repository, so a reader outside its checkout revalidates too. **Consumer action:** none.
