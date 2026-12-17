### Added

- Added `--changed-only` to [M1's ratchet gate](../modules/M1-gates-enforcement-ladder/reference/ratchet/README.md) so fast local and dispatched runs can check per-file counters (`file-lines` and `grep`) against merge-base blobs from Git without checking out a second worktree.
