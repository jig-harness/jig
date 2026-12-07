---
release: patch
---

### Fixed

- During a hub outage, the dispatcher stages observations for the last approved repositories, expires old report records, and records the queue counts on its tick receipt. Reporting resumes against the hub's current scope and acknowledgement when it reconnects.
