### Fixed

- Source-binding registry verification now bounds each individual read to 5 s and the full pass to 15 s instead of capping the entire multi-read pass at 5 s, so normal GitHub latencies around 0.5 s per read no longer fail passes with `authority-unverified`.
- In `createBindingScope`, a single slow pass (`deadline-passed`) no longer drops a recently verified binding that is still within its stated reuse validity, while real refusals, changed or withdrawn bindings, and expired evidence end authority at once.
