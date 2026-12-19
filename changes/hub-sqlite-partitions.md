### Added

- The hosted Hub’s SQLite storage checks the instance identity before accepting work. Competing claims for the same branch or tracker assignment can have only one winner.
- Trusted reads can confirm connector hints even when the two sources use different revision sequences. A trusted reread can confirm an unchanged source revision by capturing the pending webhook or connector watermark before reading. A destination confirms a grant change against the exact state it applied.
