---
release: minor
---

Verify repository and workspace write permissions on tracker comments, harden epic acceptance verdict reading against edited or unverifiable comments, expose immutable terminal transition timestamps for deterministic child watermarks, and register the `epic-acceptance-meta`, `epic-accept-claim`, and `epic-accept-request` tracker records.

### Security

- Verify GitHub repository write permission for candidate comment authors through `plugin/shared/trusted-authors.ts` (reusing cached answers from `plugin/shared/permission-cache.ts`) instead of trusting `authorAssociation` alone, and require verified non-guest team/project write membership in the Linear and Jira tracker adapters. The reader's own credential is measured too, since authorship is not permission: a read-only credential's own verdict, waiver or sweep reply carries no authority, while a marker's read-back still counts the reader's own login. The adapter's own app bot token's writes are read back without a lookup, since the collaborators endpoint refuses every app bot login, and that read-back carries no write-verified authority: the app's permission cannot be read, so its verdict, waiver or sweep reply carries none. Comments whose author authority cannot be verified fail closed (`trusted: false`, `unverifiedAuthority: true`) and block newer verdict reads as `invalid` rather than falling back to older verdicts; an own comment GitHub names no author for is read back without a write-verified authority either.
- Harden `newestEpicVerdict` and add `newestEpicAcceptance` in `plugin/shared/epic-closure.ts` to reject unreadable timestamps, `editedAt < createdAt`, any tracker-owned `editedAt` on `epic-acceptance-meta` comments, malformed envelopes, verdict/metadata mismatches, and unverifiable authors without falling back to older verdicts. A verdict comment edited to remove its last-line marker, to append a line after it, or to append a second verdict marker stays in the ordering as `invalid` — recognised by its `epic-acceptance-meta` envelope or its displaced marker — rather than disappearing and letting an older `ACCEPT` close the epic, or leaving the comment to end in the appended marker. An unreadable write permission carries no authority for a sweep reply either.

### Added

- Add `childWatermark` and `epicDescHash` in `plugin/shared/epic-closure.ts`, backed by immutable terminal transition timestamps (`terminalAt` and `Tracker.terminalTimestamps`) exposed across GitHub, Linear, and Jira batch issue reads without depending on mutable `updatedAt` timestamps.
- Register `epic-acceptance-meta`, `epic-accept-claim`, and `epic-accept-request` in `plugin/shared/records/registry-forge.ts`, document them in [plugin/RECORDS.md](../plugin/RECORDS.md), and publish their generated protocol definitions and schemas in [plugin/protocol/comment-markers.md](../plugin/protocol/comment-markers.md).
