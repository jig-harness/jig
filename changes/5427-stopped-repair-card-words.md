### Fixed

- The Inbox card of a pull request whose repair rounds stopped (including standing waits for an unrelated failed check or moved commit/base) no longer asks to take over the pull request: its title names one more round or stop only when both buttons are offered, states what happened plainly when no further round can start, and asks no question and shows no stale round buttons when the viewer is read-only, the Hub is paused, or a request is pending or finished.
