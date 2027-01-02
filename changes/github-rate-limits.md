---
release:
  harness: patch
  hub: patch
---

### Fixed

- A GitHub pickup whose issue read after the claim meets a rate limit, a lost connection or a 5xx answer waits and reads again within its claim window, honoring `Retry-After` and `X-RateLimit-Reset`. When the window ends, the Hub offers the pickup again without spending its attempt.
- The publisher takes a 429, or a 403 that names a rate limit, on a comment, a new issue, a state change, a review reply or a new pull request for a write that did not happen. It waits as long as GitHub asks (at most an hour), looks at the destination again and then writes once. Any other 4xx answer except a 408 timeout, which is asked again, to a comment, a new issue, a state change or a new pull request still goes to a person.
