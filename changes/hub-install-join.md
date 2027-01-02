### Added

- The one-machine Hub installer lets the machine join its own Hub. It asks
  first, then shows the join's code and both key fingerprints, and approves only
  that join: for the one repository, one agent at a time, for 90 days. Without a
  terminal, use `--join <owner/name>`. Once the machine has a key for the Hub, no
  further run asks. After a no, the next run on a terminal asks again. A run that
  was stopped is settled by the next one, and another machine at the Hub is named
  and left alone. Joining starts no agent. See [let this machine
  join](../tools/hub-install/README.md#let-this-machine-join).
