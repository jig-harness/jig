---
release:
  harness: patch
---

### Changed

- Within the chosen provider, the dispatcher prefers the free runner whose
  known weekly usage limit resets first, while preserving provider selection
  for the runners currently available across list order and weighted turns and
  keeping runners whose usage cannot be read last. When a provider has peers
  with a known weekly reset, peers without one are passed over alongside later
  resets, and the runner choice reason notes the earlier reset whenever that
  preference narrows the provider's candidates.
