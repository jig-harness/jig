---
release:
  hub: patch
---

### Changed

- Turning company sign-in off now ends it: a hub that starts without `oidc` ends
  every session that signing in opened and the tokens made in them, and forgets
  those people's devices for notices. Turned on again, everybody signs in anew.
  The installer's guide says how to turn it off, what proves it, and what to do
  when it goes wrong
  ([steps](../tools/hub-install/README.md#turn-company-sign-in-off)). On an
  earlier release, also run `revoke hub.json viewer <viewer>` on the server for
  each `oidc:` person that `viewers hub.json` lists.
- A hub that starts with another `issuer` or `groupClaim` now ends the tokens made
  in the sessions that it ends. This concerns people who signed in with the
  company's provider and whom you had also allowed by name: they sign in and make
  a new token for their command line or agent. People who come in through the
  front (`front:`) and tokens that you made on the server go on as before.
