### Added

- Added the server-only `reason` Hub administration command (`reason <config>
  show <request ID>` and `reason <config> remove <request ID>`). It shows a
  control request's stored free-text reason or its removed state, removes the
  text from the independent store while leaving the control, its log entry and
  its digest unchanged across restores, and records who removed what and when
  without the text.
