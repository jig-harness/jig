---
release:
  harness: patch
---

### Fixed

- The Hub dispatcher's registry gateway now records distinct refused `host:port` pairs from `CONNECT` requests (or `a malformed request` when the request line is not a well-formed `CONNECT host:port HTTP/1.1`, keeping no path, query, header or credential), and a failed workspace setup step's diagnostic names the hosts refused during that step and notes that allowed hosts can be added under `registries` in `host.json`, or that `registries` cannot name a refused host that is not a lower-case host name.
