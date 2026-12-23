### Fixed

- Viewer `work.list` and `work.show` include work from repositories that only
  an [enrolled private connector](../packages/hub/README.md#private-connectors)
  reports when the viewer's grant covers them, with the same filtering, paging
  and cursors as the Hub's own repositories. Pull requests are scoped to
  their forge, and the Hub refuses repository configurations with ambiguous
  IDs or current grant names.
