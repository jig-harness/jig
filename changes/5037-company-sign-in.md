---
release:
  hub: minor
breaks_older_readers: true
---

### Added

- The dashboard offers "Sign in with your company" when the hub knows the
  company's identity provider. The front for a private network passes the
  sign-in and its session on, and limits how often each person begins one. The
  way in through the private network stays as it is. The installer turns it on
  with `--oidc-file`
  ([setup](../packages/front/README.md#sign-in-with-your-company)).
