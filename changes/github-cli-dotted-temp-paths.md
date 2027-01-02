---
unreleased: "CLI test-double recognition under dotted temp directories only, no user-facing behavior changed"
---

### Fixed

- A GitHub CLI test double under a temporary directory is recognized even
  when one of the child directory names starts with two dots. The direct
  GitHub client then keeps using the command-line test double.
