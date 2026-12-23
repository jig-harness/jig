### Fixed

- Viewer `work.list` and `work.show` include work from repositories that only
  an [enrolled private connector](../packages/hub/README.md#private-connectors)
  reports when the viewer's grant covers them, with the same filtering, paging
  and cursors as the Hub's own repositories. Pull requests are scoped to
  their forge across work reads, native-only feeds and `work.rounds`, existing
  configurations with coinciding numeric IDs or ambiguous grant names remain
  accepted for startup and connector intake while colliding bindings (including
  native repositories sharing a case-insensitive name) are omitted from viewer
  reads, and connector-only `github.com` repositories honor the viewer's
  configured GitHub login in `Mine`.
- Measurement rows check the forge of the work's offered inputs. Measurement
  totals exclude unauthorized forge partitions and withhold figures whose
  stored repository IDs could refer to an unauthorized forge. Fleet-wide
  usage and priorities require unambiguous native repository names.
