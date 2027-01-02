---
release:
  plugin: minor
---

### Removed

- **Breaking:** `jig dispatch dashboard` (its foreground server, `--install`,
  `--uninstall`, `--status`, `--access` and `--snapshot`) and the page it
  served are gone from the `hub-1.0` line. The hosted hub's Relay page is
  meant to replace them but is not shipped yet, so until it is no browser
  page shows the line. **Consumer action:** advised at instructions. Remove the
  steps that open the dashboard from runbooks for hosts on this line. A host
  that needs the dashboard stays on `main`'s release, which still serves it.
  **Detect:** `text:jig dispatch dashboard`.
- The dashboard's own timer job (`jig-dispatch-dashboard`, label
  `dev.jig.dispatch-dashboard`) stays on a host that installed it, since this
  line has no `jig dispatch install` to remove it. **Consumer action:** advised
  at machine. Before upgrading a host that installed the dashboard, run
  `jig dispatch dashboard --uninstall --yes` with `main`'s release. Turn off a
  private-network front with its own route command
  (`tailscale serve --https=<port> off`, with `--set-path=<path>` where the
  route used a path), never `tailscale serve reset`, which removes every route.
- The dashboard's `dashboard.*` machine settings may stay in the machine's
  dispatch file. This line neither reads nor checks them. **Consumer action:** none.
