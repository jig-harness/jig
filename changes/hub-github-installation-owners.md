---
release: minor
---

### Security

- Limit a hub's GitHub App to the installation owners in `webhooks.github.owners`. The hub drops other owners' webhook deliveries and skips their repository reads and redelivery requests. `jig doctor hub` inventories the App's installations and flags owners outside the list.
