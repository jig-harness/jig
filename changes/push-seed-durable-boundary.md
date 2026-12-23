### Fixed

- A Hub restart after a failed Push seed seal keeps the captured seed
  boundary and baseline entries, so notices decided in between are not
  lost or replayed as backlog.
- Replaying a decision after a crash between the recovery log append and
  the local commit records its Push transition keys at the decision's
  serial, so a device that subscribed later does not receive an older
  notice after the same work is edited.
- A failure to inspect a decision's Push transition keys refuses and rolls
  back that decision before it enters the recovery log instead of hiding
  the transition's first position.
