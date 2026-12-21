### Fixed

- The Hub dispatcher's registry gateway now records distinct refused `host:port` pairs from `CONNECT` requests (or `a malformed request` when the request line is not a well-formed `CONNECT host:port HTTP/1.1`, keeping no path, query, header or credential), and failed workspace setup diagnostics name those hosts and note that allowed hosts can be added under `registries` in `host.json`.
