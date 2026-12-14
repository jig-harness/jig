---
release: minor
---

Route shared-record callers through one `records.shared` factory and widen shared-record targets for multi-host pickup work keys.

### Added

- Shared records (`plugin/shared/records/shared-factory.ts`): added `openSharedRecords` to construct `SharedRecords` from a `records.shared` value, refusing an unknown value with a coded failure (`unknown-medium`), instead of instantiating the forge implementation directly. **Consumer action:** none.
- Shared records (`plugin/shared/records/shared.ts`): widened `SharedStage` to include `"pickup"` and `SharedTarget` to accept either a pull-request target (`{ repo, pr }`) or a pickup work-key target (`{ repo, item }`), while keeping pickup claims opt-in with zero reads or writes on the forge medium. **Consumer action:** none.

### Changed

- Dispatcher tick, launch settlement (`tick-shared.ts`, `tick-reads.ts`, `tick-comments.ts`, `shared-launch-ends.ts`, `cleared-claims.ts`, `shared-launches.ts`), `steward-retry-followup`, `jig dispatch marker`, and `jig ask` (`drive` and `followup`): took the medium from the machine file in `plugin/dispatch/lib/shared-records-config.ts` and routed every shared-records caller through `openSharedRecords` while preserving the tick's single-read comment cache and existing forge comment formats. **Consumer action:** none.
