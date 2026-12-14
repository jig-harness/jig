# Hub and Dispatch · Relay design review

The [prototype](relay-dashboard/README.md) records the approved interface. This is a source handoff. The [rubric](rubric.md) below covers visual fidelity, interactions, stack and sample data. The reviewed source is preserved at the commit below so a future comparison can retrieve the same baseline.

Reviewed source baseline: `c0708fefedfc3cde4b01ccf3c3589c6cb3832e7c`

| Block | Result | Evidence |
|---|---|---|
| Brand | pass | [Logo](relay-dashboard/src/Logo.tsx) retains Jig's geometry. Work, Merge, Inbox and Health match the approved Chrome renders in light and dark at widths of 320, 390 and 1920 pixels. |
| Scenarios | pass | Work, Merge, Inbox, Health and alternative first picks 83 and 88 render at each width in both themes. Every ready candidate has a local merge preview. |
| Weight | pass | The [build](relay-dashboard/build.ts) uses the repository's existing Bun, React and Lucide packages. The standalone page embeds its assets and runs offline. |
| Neutral data | pass | [Work fixtures](relay-dashboard/src/work.json), [ready changes](relay-dashboard/src/mergeData.ts) and [sample reports](relay-dashboard/src/healthData.ts) use fictional repositories, hosts and identifiers. |

Bar outcome: pass
