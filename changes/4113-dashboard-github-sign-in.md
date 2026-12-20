### Added

- The dashboard can sign you in to GitHub through the Hub's GitHub App
  instead of a pasted token. GitHub shows a code to enter at
  `github.com/login/device`; the token acts as you, renews itself from a
  refresh token, and stays in the browser behind local unlock, never on the
  Hub or a host. The front passes the two sign-in requests on and keeps
  nothing. When you revoke the App's access, every act stops and asks you to
  sign in again. The pasted token keeps working
  ([setup](../packages/front/README.md#sign-in-to-github-through-the-hubs-app)).
