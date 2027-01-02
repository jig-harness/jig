---
release:
  hub: minor
---

### Added

- `doctor` checks company sign-in in one go: the settings, the file of the client
  secret, the provider, the names that another issuer left behind, who still
  comes in through the front, and whether the provider sends groups. It says
  what is wrong without printing a secret. For an installed hub it also checks
  that the dashboard's host name serves nothing else
  ([what it looks at](../packages/hub/README.md#people-of-the-companys-identity-provider)).
