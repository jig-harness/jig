# Factory Atoms Visualizer

Teams adopting a [software factory](../../GLOSSARY.md#software-factory) struggle to see how Jig's pieces fit together at the same time: a single pull request's bounded review loop, a host's six-column dispatch board, and a multi-host fleet reporting to a non-authoritative hub. Without a shared visual model, documentation drifts from the real state machine and slides hardcode stale diagrams.

This tool provides a zero-dependency, deterministic semantic-zoom visualizer over eight canonical Jig scenarios (`S1`–`S8`) rendered cleanly across three conceptual scales:

- **Micro** — single pull request anatomy: automated checks, base conflict status, review thread outcomes, framed decision parks, and readiness up to Human Merge.
- **Meso** — single-host six-column [execution line](../../GLOSSARY.md#line) (`Coming`, `Picking up`, `Driven`, `Needs you`, `Ready to merge`, `Merged`), the vertical Human Merge stop-wall, and the dashed post-merge follow-up channel for indirect re-entry.
- **Macro** — multi-host fleet view showing independent local dispatchers reporting inward (`report` / `read` / `changes`) alongside forge webhooks into a non-authoritative Hub that never commands hosts.

## Layout

| File | Role |
| --- | --- |
| `model.ts`, `validate.ts` | Closed domain unions and deterministic invariant validator for `ADR-0003`, `ADR-0010`, `ADR-0013`, `ADR-0016`, `ADR-0024`, `ADR-0025`, and `ADR-0029`. |
| `scenarios.ts`, `scenario-builders.ts`, `scenarios-*.ts` | Eight deterministic scenarios (`S1`–`S8`) with neutral identifiers, timeline steps, rest frames, and seamless Web Animations tracks. |
| `glyphs.ts` | Pure vector symbol sprite (`24x24` icons plus the `#sym-human-hex` double-ring hexagon reserved exclusively for Human Merge). |
| `styles.ts` | Host-scoped styles (`.fav-root`) with `luminous-studio` and `jig-paper` themes, compositor-only motion, print and reduced-motion rest frames, and a `14px` text floor. |
| `render.ts`, `render-views.ts` | Pure deterministic markup and vector renderers for `interactive` and presenter-driven `deck-step` modes. |
| `runtime.ts` | Zero-dependency browser controller for phase-pinned Web Animations, interactive switching, and `data-step` observation. |
| `build-preview.ts` | Command-line builder producing an offline single-file dual-theme preview. |
| `model.test.ts`, `browser.test.ts` | Unit invariant, contract, and Playwright Chromium verification suites. |

## Usage

Generate the standalone offline dual-theme preview:

```sh
bun tools/factory-atoms/build-preview.ts
```

This writes `.context/factory-atoms-preview/index.html`, which opens directly in any browser with zero network requests. Pass `--out <path>` or `--theme jig-paper` to customize the build.

Run the unit and browser verification suites:

```sh
bun test tools/factory-atoms/model.test.ts tools/factory-atoms/browser.test.ts
```

Set `JIG_REQUIRE_BROWSER=1` to fail closed if no local Chromium binary is available.
