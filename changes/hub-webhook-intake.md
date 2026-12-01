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
  every served team is dropped, unless the hub holds the issue, which is
  then kept as the issue's departure with its content cleared.
- With a GitHub App configured (`webhooks.github.app`), the hub reads the
  App's delivery log every 10 minutes and asks GitHub to resend each
  delivery that failed or timed out and that it has not admitted, within
  GitHub's 3 days. The hub writes nothing else on GitHub or Linear.
- `jig hub rotate webhook <source>` adds a fresh secret beside the live one
  and prints it once; the hub takes either while both are live, so a
  rotation drops no delivery, and `--finish` drops the older. The secrets
  live in `~/.jig/hub/secrets/`, mode 0700 and 0600, and the running hub
  reads a rotation without a restart.
- `jig doctor hub` checks each served source's secrets file, the App's
  permissions (read-only, never Contents), the App's webhook subscription
  from its delivery log, and a signed `ping` sent to the running hub's
  webhook listener. [plugin/hub/README.md](../plugin/hub/README.md) covers
  creating the App and the Linear application, and publishing only
  `/webhooks/` through Cloudflare Tunnel or Tailscale Funnel.
