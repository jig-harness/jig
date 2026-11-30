---
release: minor
---

### Added

- A Linear change probe: a comment, an assignment, a state change or a
  label on a Linear item the dispatcher serves wakes the ticks of the
  repositories that read it within its interval (a minute by default,
  `change_probe.linear`), not at the next sweep. It is its own job on its
  own timer, `jig dispatch probe --service linear --apply`
  (`jig-dispatch-probe-linear`, `dev.jig.dispatch-probe-linear`), which
  `jig dispatch install` writes beside the forge's where the machine file
  serves a person with a Linear identity or a tick recorded a Linear scope,
  and which waits for the ticks it wakes. Each applying tick records the
  Linear scope (adapter, instance, credential and team) each repository it
  opened reads; the probe asks each scope once, in one request for the
  latest issue and the latest comment updated since its last answer among
  the issues assigned to the scope's served people, the issues its reading
  names and their children, and a positive answer wakes every repository
  of the scope. The tick's own changed-since mark never moves with it.
  A rate-limited answer wakes nothing and holds the scope until the reset
  the answer names; a scope that gets no answer, or whose credential in the
  probe's environment is not the one the tick read it with, wakes nothing,
  says so and exits `1`. Its requests are recorded in the cost ledger under
  `probe` (`TrackerChangeProbe`) and admitted against the probe share of
  Linear's requests and complexity points, and its interval's floor counts
  one request a scope. Its job reads no shell profile: on a systemd host,
  give `jig-dispatch-probe-linear.service` the Linear credential the tick
  has (`LINEAR_API_KEY`), in a drop-in as for the tick; a host whose Linear
  credential is the `linear` client's has no probe, since no other process
  can identify that credential, and its changes wait for the sweep
  ([CONFIGURATION.md](../plugin/CONFIGURATION.md)). `jig upgrade` refreshes
  the Linear probe's job only where it is installed: a host gets it at its
  next `jig install dispatch --yes`, run after an applying tick has recorded
  its Linear scopes where the machine file names no Linear identity under
  `serve`.
