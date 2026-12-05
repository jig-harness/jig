---
release: patch
---

### Fixed

- A person's off-hours autonomy level and schedule take precedence over the repository's settings. Environment settings take precedence over both, and the trusted repository ceiling still caps the effective level. The configuration inspection (`jig-config.ts`) reports the off-hours fields under the same precedence, so it names the settings that apply.
