---
release: patch
---

### Changed

- The plugin and the reference gates read YAML with js-yaml 4.3.3, which refuses a binary value used as a mapping key and shortens a very long list used as one. Files that do neither read as before.
- The plugin's command-line parser is Optique 1.4.0, and the changelog skill's workflow template pins `actions/create-github-app-token` 3.5.0.
