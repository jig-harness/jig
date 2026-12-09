---
release: patch
---

### Fixed

- `/jig:plan-epic` now computes and verifies its `## Execution Plan` render stamp over a canonical Markdown form that survives tracker normalisation on save (top-level and nested bullet markers, reflowed and padded tables, delimiter-row widths, blank lines and trailing whitespace) while still flagging genuine hand edits as stale and approval-gated.
- When a tracker rewrites a freshly written `## Execution Plan` section into a form the canonical hash still cannot reconcile, `apply` now stops with a distinct explained failure (exit `15`, listing the section as written and unverified in one audit comment) instead of leaving a `renderPlan` residue that subsequent runs rewrite in a loop.
  **Consumer action:** advised at instructions. Where your runbooks describe `/jig:plan-epic apply` as safe to repeat after exit `4`, add that exit `15` means the tracker rewrote the section and the saved text should be inspected first. **Detect:** `text:plan-epic`.
