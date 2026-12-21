### Added

- Set an optional `--agents-total` cap in the [discovery budget check](../modules/M0-instruction-architecture/reference/context-budget/README.md) to catch growth in total agent description text in CI.

### Changed

- The [discovery budget check](../modules/M0-instruction-architecture/reference/context-budget/README.md) now accepts only plain decimal digits for its numeric limits, so a value such as `1.00000000000000001`, `1e3` or `0x10` is a usage error instead of being rounded or converted.
