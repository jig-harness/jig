---
release: minor
---

A drive whose driver died is noticed within minutes, not hours, and a drive
that ends always says so.

### Changed

- [`/jig:drive-pr`](../plugin/skills/drive-pr/README.md#how-a-dead-driver-is-noticed):
  a running drive renews its ledger's heartbeat every 3 minutes, through every
  pass and every wait, and the ledger says that it does. Another clone may take
  over a drive that has missed three of those beats, 9 minutes after the last
  one, instead of after four hours. A driver on an earlier release declares no
  beat and keeps the four hours, and so does the threshold at which the doctor
  calls a live drive `WEDGED`. The beat costs a running drive two forge
  requests every 3 minutes.
- A refusal to drive beside another clone's driver says that the driver may
  have died and when a takeover becomes possible.
- [The dispatcher](../plugin/README.md#the-dispatcher): a `jig:rearm` request on
  a drive whose heartbeat has lapsed is no longer left waiting because the
  ledger says `running`; the dispatcher takes the drive over on the host that
  holds its tree.

### Fixed

- A `running` ledger whose driver this host shows gone counts as stopped at
  once, for a re-arm, for a takeover and for the dispatcher, however fresh its
  heartbeat.
- A drive ended by Ctrl-C or another signal marks its own ledger stopped.
- A drive whose last ledger write fails, because the forge's limit is spent or
  the disk is full, keeps its exit on the host, and the next recovery or
  dispatcher tick publishes it.
- A drive that ends but keeps its locks, since a pass may still act, says so in
  its ledger instead of reading as an ordinary running drive.
