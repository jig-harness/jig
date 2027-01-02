---
release:
  harness: patch
  hub: patch
---

### Fixed

- Outbound HTTP transports now enable `keepalive` only for `GET` requests, preventing `PUT` and `DELETE` writes from being sent twice when a reused connection drops before response headers arrive. **Consumer action:** none.
