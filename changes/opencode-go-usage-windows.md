---
release: minor
---

### Added

- The dispatcher reads an OpenCode Go account's usage windows (the plan's rolling five hours, its week and its month) before each launch on it, so a spent window parks the account until it resets instead of being found by a pass that fails with a 429. The read runs in the launch's wrapper once the account's key resolves: one request to the base URL's origin and `/zen/go/v1/usage`, with a deadline of 10 seconds, recorded in the cost ledger under `model-provider:opencode-go` (operation `UsageRead`) and reused for 5 minutes, so an account costs about one request every 5 minutes (launches that start together after a reading expires may each send one). A window that is `rate-limited` or at 100% parks the account until its reset (the latest one when several are spent, and never more than 32 days ahead), and the drive or item is launched again once the park lifts, without a person; a 401 or 403, an `AuthError` or an `EntitlementError` holds the account as a refused credential is held; any other failure lets the launch go ahead. The key stays in the wrapper's memory: the reading is kept under the dispatch state's `usage-windows/` without it. See [plugin/CONFIGURATION.md](../plugin/CONFIGURATION.md#the-spend-cap-a-passs-cost-and-a-providers-refusal).
- `jig budget` and the dispatch dashboard show an OpenCode Go account's usage windows: each window's percent used and its reset, when they were read, and the last read's failure.

### Fixed

- A provider account's launch that its wrapper refused before the stage started (the credential refused or not resolved in time, or the account no longer the one admitted) recorded exit `2`, which a drive's readers took for `drive.ts`'s usage error: the drive was held for a person until its ledger moved. Such an exit is now marked as the wrapper's refusal and the log shows it as refused before its stage. A refusal that parks or holds the account spends no attempt, is published to other hosts as never executed, and the drive or item is launched again once the account admits it; one that holds nothing (the credential command timed out, the account changed) counts as an attempt, so it stops at the drive's attempt limits. A park or hold that cannot be written keeps the account closed until a person clears the launch's record.
