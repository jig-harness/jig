---
release:
  harness: patch
  hub: patch
---

### Changed

- Publish results that change protected paths from Work on a phone or
  computer. The approval button names the protected change and shows the
  affected paths above it.
- Use quoted `!` globs to exempt regular files from configured publishing and
  dashboard merge protection. On `hub-1.0`, the merge policy exempts regular
  Markdown under the Hub, front and dispatcher packages. Fixed protections
  still apply.
