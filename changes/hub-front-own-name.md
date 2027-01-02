---
release:
  hub: minor
---

### Added

- Open the Hub's dashboard at a name in your own domain, still only from your
  Tailscale network. The [trusted front](../packages/front/README.md#use-a-name-of-your-own)
  serves HTTPS itself, takes a renewed certificate without a restart, and asks
  the local Tailscale who is connecting. The setup behind Tailscale Serve works
  as before.
