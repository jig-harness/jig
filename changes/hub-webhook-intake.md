---
release: minor
---

### Added

- The hub takes signed webhooks from its GitHub App and its Linear
  application on `/webhooks/github` and `/webhooks/linear`, for the sources
  its settings name (`webhooks.github`, `webhooks.linear.queues`). Each
  delivery's signature is verified before anything in it is read, its body
  is at most 25 MiB, each source sends at most 100 a second (429 above
  it), and a Linear delivery more than a minute old is refused. A delivery
  is admitted once by its id and acknowledged at once; one whose body the
  hub already holds changes nothing. A Linear delivery for an issue outside
  every served team, or naming no team, is dropped, unless the hub holds
  the issue (keeps a body for it): a move out is then kept as the issue's
  departure with its content cleared. Each repository, and the directory,
  holds at most 100 MiB of delivery bodies; a delivery past that is
  admitted by its id alone and marked to be read from its source instead.
- With a GitHub App configured (`webhooks.github.app`), the hub reads the
  App's delivery log every 10 minutes, back to where its last run reached
  less 15 minutes and never past GitHub's 3 days, and asks GitHub to
  resend each delivery that failed or timed out and that it has not
  admitted, at most 3 times a delivery. The hub writes nothing else on
  GitHub or Linear.
- `jig hub rotate webhook <source>` adds a fresh secret beside the live one
  and prints it once; `--secret-stdin` adds the secret the sender made
  (Linear makes a webhook's own) from standard input instead. The hub
  takes either while both are live, so a rotation drops no delivery, and
  `--finish` drops the older. The secrets
  live in `~/.jig/hub/secrets/`, mode 0700 and 0600, and the running hub
  reads a rotation without a restart.
- `jig doctor hub` checks each served source's secrets file, the App's
  permissions (read-only, never Contents), the App's webhook subscription
  from its delivery log, and a signed `ping` sent to the running hub's
  webhook listener. [plugin/hub/README.md](../plugin/hub/README.md) covers
  creating the App and the Linear application, and publishing only
  `/webhooks/` through Cloudflare Tunnel or Tailscale Funnel.
