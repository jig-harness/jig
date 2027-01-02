---
release:
  hub: patch
---

### Security

- The dashboard no longer opens on the machine that the Hub's
  [trusted front](../packages/front/README.md#what-it-lets-through) runs on when
  you use Tailscale Serve. Under a name of your own this was already so; the rule
  now holds for both ways in. If you opened it there, open it from another device
  that is signed in to your tailnet. A sign-in to Jira whose browser runs on that
  machine no longer finishes by itself: paste the address of its last page into the
  waiting command.
