---
release:
  plugin: patch
  harness: patch
  hub: patch
---

### Changed

- The plugin and the reference gates read YAML with js-yaml 4.3.3, which handles mapping keys differently when a key is a list or a binary value: it refuses a binary key, shortens a list key after 20 items or 256 characters, and reads a binary value inside a list key as `[Binary]`. A configuration file that uses such keys can now be refused, for example when two shortened keys become equal, or a key can no longer be found under its full text; give it plain text keys. Files with only text, number and other plain keys, as well as ordinary lists used as values, read as before.
- The plugin's command-line parser is Optique 1.4.0, which reports inherited property names passed to `jig completion` (such as `toString`) as unsupported shells (exit 2) instead of throwing an error (exit 1).
