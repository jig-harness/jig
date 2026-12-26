---
release: patch
---

### Changed

- The plugin and the reference gates read YAML with js-yaml 4.3.3, which reads mapping keys differently when a key is a list or a binary value: it refuses a binary key, shortens a very long list, and reads a binary value inside a list as `[Binary]`. Files with only text, number and other plain keys read as before.
- The plugin's command-line parser is Optique 1.4.0, and the changelog skill's workflow template pins `actions/create-github-app-token` 3.5.0.
