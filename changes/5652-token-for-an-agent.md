---
release: minor
---

### Added

- A person can make a token for an agent they talk to, in the dashboard under
  *Jig tokens*, and let that agent create topics. Such a token reaches the
  topics it creates and those named for it, and no other topic of the person.
  Every other token is a program's: those that exist, those that the server's
  command makes, and a service's. No operation offers topics yet.
  **Consumer action:** advised at machine. Update the front together with the Hub. With an older
  front the dashboard revokes a new agent's token and says so.
