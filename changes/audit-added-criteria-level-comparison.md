### Fixed

- Audit comparisons (`record compare` and the "Since the last audit" section of
  the audit report) measure both the prior and current records over the prior
  audit's criterion set, so a criterion Jig added after the prior plugin
  version (`since:`) no longer reports a module's attained level as having
  moved down. When added criteria change a module's standing, the level under
  today's full catalog is carried alongside (`currentCatalog`) and shown in its
  own column.
