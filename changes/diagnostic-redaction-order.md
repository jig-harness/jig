---
release: patch
---

### Security

- Diagnostic redaction now identifies credential assignments before masking ambient environment values, preventing a retained diagnostic tail from exposing the assignment's value. **Consumer action:** none.
