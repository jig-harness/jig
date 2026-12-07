---
release: patch
---

### Fixed

- During a hub outage, the dispatcher stages observations for the last approved repositories, expires old report records, and records the queue counts on its tick receipt. Reporting resumes against the hub's current scope and acknowledgement when it reconnects.
- Receipt pages whose replies were lost now count toward the outbox byte bound, restored repositories stage their missing receipt rows, and upgrades during an outage preserve unknown line-splitting support so oversized dashboard lines remain queued.
