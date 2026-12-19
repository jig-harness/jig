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
  `dev.jig.dispatch-dashboard`) is removed by the next
  `jig dispatch install --yes` or `jig dispatch install --uninstall --yes`
  on a host that still has it, and both leave a host without it alone. The
  same run removes the reader's install marker, which stops a reader still
  running, and reports one that does not stop.
  **Consumer action:** advised at machine. Run `jig dispatch install --yes`
  once after upgrading a host that installed the dashboard, and turn off the
  private-network front the removed phone guide added with its own route
  command (`tailscale serve --https=<port> off`, with `--set-path=<path>`
  where the route used a path), never `tailscale serve reset`, which removes
  every route; a reverse proxy removes only the route it added.
- The dashboard's `dashboard.*` machine settings are still read and checked,
  and nothing serves a dashboard from them; `plugin/CONFIGURATION.md` lists
  them as retired. **Consumer action:** none.
