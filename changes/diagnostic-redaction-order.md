---
release: patch
---

### Security

- A Git command's error output is redacted as it streams: credential spans, remembered secrets and environment values are each found in the original text, so no replacement can hide another's match, and the output bound counts the bytes the command sends, so a redactor holding text back cannot let a noisy command grow without limit. **Consumer action:** none.
