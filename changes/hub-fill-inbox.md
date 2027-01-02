---
release:
  hub: minor
---

### Added

- Filled the hosted Hub viewer feed's Inbox (`viewer.snapshot` and `viewer.changes`) with escalated writes (including item names), publications waiting for approval, repair rounds and follow-ups handed to a person, merge-ready pull requests (excluding pull requests with a live standing/automatic merge wish), human-blocked pull requests (changes requested, approval needed, human gate), and exhausted work items in priority order, scoped to the viewer's grant and visible hosts.
- Updated the Relay Inbox view and navigation tab badge to count all confirmed waiting Inbox items, mount direct publication approval and retry controls on confirmed Inbox cards, suppress actions and counts for unconfirmed device-kept cards, explicitly name framed agent questions as not covered yet, and report partial source coverage or 200-item truncation instead of misleading counts.
