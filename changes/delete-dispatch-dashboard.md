---
release: minor
---

### Removed

- **Breaking:** `jig dispatch dashboard` (its foreground server, `--install`,
  `--uninstall`, `--status`, `--access` and `--snapshot`) and the page it
  served are gone from the `hub-1.0` line. The hosted hub's Relay page is
  meant to replace them but is not shipped yet, so until it is no browser
  page shows the line. **Consumer action:** advised at instructions. Point runbooks that open the
  dashboard at `jig ask`, `jig dispatch log` and `jig dispatch line --json`.
- The dashboard's own timer job (`jig-dispatch-dashboard`, label
  `dev.jig.dispatch-dashboard`) stays on a host that installed it, since this
  line has no `jig dispatch install` to remove it. **Consumer action:** advised
  at machine. Remove the job with `main`'s release before upgrading a host that
  installed the dashboard, and turn off the private-network front the removed
  phone guide added with its own route command
  (`tailscale serve --https=<port> off`, with `--set-path=<path>` where the
  route used a path), never `tailscale serve reset`, which removes every
  route; a reverse proxy removes only the route it added.
- The dashboard's `dashboard.*` machine settings are still read and checked,
  and nothing serves a dashboard from them. **Consumer action:** none.
