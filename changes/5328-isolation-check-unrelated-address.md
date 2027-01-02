---
release:
  harness: patch
---

### Security

- Before a managed agent starts, the check inside its isolation now also asks
  the way out for one address that is neither a forge nor a model, and refuses
  the launch unless that address is refused, too. Until now it asked only about
  the installed forges, so a way out that let every other address through would
  have passed. The address is a reserved name that can never be a real host, and
  asking for it sends nothing off the machine. **Consumer action:** none.
