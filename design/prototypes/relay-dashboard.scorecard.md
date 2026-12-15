# Hub and Dispatch · Relay design review

The [prototype](relay-dashboard/README.md) records the approved interface. This source handoff exercises only the Brand, Scenarios, Weight and Neutral data blocks of the [rubric](rubric.md). The outcome applies only to those blocks. The remaining blocks are unscored. In particular, Truth needs verification against the [implementation handoff](relay-dashboard/README.md#implementation-handoff), and Keyboard and Contrast need separate testing.

Reviewed source baseline: `21491df8f82e6ae4763900f82d9c046b7f159501`. It predates the revised pickup-wait wording; the reviewed source is the head of this pull request, and a rebuild at the baseline shows the earlier "Holds released" text.

| Block | Result | Evidence |
|---|---|---|
| Brand | pass | [Logo](relay-dashboard/src/Logo.tsx) retains Jig's geometry. Work, Merge, Inbox and Health match the approved Chrome renders in light and dark at widths of 320, 390, 1440 and 1920 pixels. |
| Scenarios | pass | Work, Merge, Inbox and Health render at each width in both themes. Merge shows [83 first by default](relay-dashboard/src/mergeData.test.ts) and 88 as an alternative first pick. Every ready candidate has a local merge preview. |
| Weight | pass | The [build](relay-dashboard/build.ts) uses the repository's existing Bun, React and Lucide packages. The standalone page embeds its assets and runs offline. |
| Neutral data | pass | [Work fixtures](relay-dashboard/src/work.json), [ready changes](relay-dashboard/src/mergeData.ts) and [sample reports](relay-dashboard/src/healthData.ts) use fictional repositories, hosts and identifiers. |

Bar outcome: pass
