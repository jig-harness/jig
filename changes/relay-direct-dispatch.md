---
release:
  hub: patch
---

### Changed

- Dispatching a hosted GitHub issue from Relay now sends `work.dispatch`
  directly to the Hub first (under the person's dashboard session, `Origin`,
  `X-Jig-Csrf`, and `work.operate` grant) and adds the configured pickup
  label on GitHub second, so offers reach the enrolled host without waiting
  on the five-minute GitHub listing even when the Hub's GitHub read budget
  is spent. Labels added by other actors stay picked up by the Hub's own
  reads.
- Relay now hides the Dispatch button (instead of showing a disabled button)
  when a person lacks `work.operate` or an item cannot be dispatched, and
  explains holds, blockers, quarantine, or label failures in Work.
