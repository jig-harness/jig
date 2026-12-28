---
release: patch
---

### Changed

- The plugin and the reference gates read YAML with js-yaml 4.3.3, which handles mapping keys differently when a key is a list or a binary value: it refuses a binary key, shortens a very long list key, and reads a binary value inside a list key as `[Binary]`. Files with only text, number and other plain keys, as well as ordinary lists used as values, read as before.
- The plugin's command-line parser is Optique 1.4.0, which reports inherited property names passed to `jig completion` (such as `toString`) as unsupported shells (exit 2) instead of throwing an error (exit 1).
