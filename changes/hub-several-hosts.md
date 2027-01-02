---
release:
  hub: minor
---

### Added

- A hosted Hub offers work to more than one enrolled host. Each issue, repair
  round and follow-up goes to one host whose grant names its repository and
  that has connected with that grant; a round or follow-up prefers the host of
  the work's last attempt. With several hosts, a host also needs a free slot
  among those approved at its enrollment, and one that has not asked for its
  feed in two minutes gets nothing new. `dispatch` refuses with `hosts-busy`
  when no such host may take the issue, and no longer with `several-hosts`.

### Fixed

- An attempt whose host stopped mid-attempt no longer holds its issue for good.
  A minute after its lease runs out, the Hub ends it as `released:lease-lapsed`
  and gives the issue's attempt back once, so another host takes it. An attempt
  whose result waits for its owner stays with its own host. After its own start
  the Hub waits six minutes first, so that a host can hand in what it finished
  while the Hub was away.
