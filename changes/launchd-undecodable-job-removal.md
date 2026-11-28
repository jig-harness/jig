---
release: patch
---

### Fixed

- `jig uninstall` can again remove a launchd job whose plist is not UTF-8.
  The snapshot taken before a removal now keeps such a job's exact bytes
  instead of refusing it, so the removal goes ahead, and a failed removal
  puts the file back byte for byte. An install or `jig upgrade` still
  refuses the job, as before.
- When a launchd plist's bytes are not valid UTF-8 (for example ISO-8859-1
  text with no encoding declared), the refusal now says to re-encode the
  file as UTF-8 with `iconv`, since `plutil -convert xml1` cannot read that
  file either. A plist that declares another encoding is still converted
  with `plutil`.
