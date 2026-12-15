# Relay website review

[Prototype](relay-website/README.md) · [Rubric](rubric.md)

Export base: `760af669d64643a486cc4315aa521cc6b83f3087` plus the website
study in this change. Chrome at 320, 390 and 1440 CSS pixels in light and
dark themes. Phone widths use emulation. This is a review of the prototype,
separate from site acceptance. The independent Codex review on 2026-12-15
exercised the practice scenarios by keyboard at every listed width and
theme. The contrast assessment covers rendered samples and solid text
pairs. Verify composited contrast over moving backgrounds and check
external destinations before final acceptance. The sampled results cannot
certify every frame.

The [builder](relay-website/builder/README.md) review used commit
`51d911d0851283614325197a18e0ee3f3a82e88e` plus the integration changes.
In Chrome at 320, 390 and 1440 pixels in both themes, an independent
reviewer used keyboard search and field links, checked the guide and
catalog return paths, and exported, imported and compared drafts.
Leaving a changed draft prompted for confirmation. Going back kept
the controls and preview in agreement. The offline review checked each
field and destination pair through site search and the builder link
handler. A separate pass exercised each editable starter at 320 pixels
and sampled the layout at 800 and 1024 pixels. The drafts stayed local.

| Block | Result | Evidence |
|---|---|---|
| First question | pass | [Home](relay-website/index.html) states what Jig does, when work can pause and who merges above the fold at 320 × 640. |
| Above the fold | pass | At 1440 × 900 the opening, diagram, first action and audit link fit together without horizontal scroll. |
| Keyboard | pass | Follow the home steps, inspect an event, dismiss its explanation, change guide states and search for `drive.max_rounds`. Focus is outlined in both themes. |
| Contrast | pending | Solid text pairs meet the size-dependent contrast thresholds in both themes. Status labels, shapes and route patterns distinguish outcomes without color. Composited contrast over moving backgrounds still needs assessment before this block can pass. |
| Weight | pass | Local HTML, styles, scripts, images and font. The examples require no framework or server. |
| Truth | pass | The [station map](relay-website/atlas.html) dates its recorded run. The gallery names the prototype. The guides simulate actions and need no server changes. |
| Brand | pass | Jig's mark and lettering keep the original paths. The [design system](relay-website/language.html) shows both palettes and motion settings. |
| Decisions argued | pass | [Handoff](relay-website/README.md#what-to-build-from) and [content map](relay-website/sitemap.html) explain the introduction, diagram choices, navigation and reference placement. |
| Neutral data | pass | Sample names, repositories and changes are fictional. Real Jig evidence is explicitly sourced. |

Bar outcome: pending composited contrast assessment
