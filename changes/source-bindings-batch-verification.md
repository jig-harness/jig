### Added

- The source-binding registry service can verify several subjects in one call through `verifyMany`. It reads and verifies the registry's protection, branch head and checkpoint once, reads each subject's own history concurrently, and returns each result or refusal in the input's order, so checking every bound repository before a Hub starts no longer waits for each repository one after another.
