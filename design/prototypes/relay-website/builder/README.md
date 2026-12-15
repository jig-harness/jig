# Jig configuration builder

Keep the [website prototype](../README.md) together. Choose **Configure** on the [home page](../index.html) or open the [builder](index.html) directly. It works offline in a modern browser with JavaScript enabled. The [field index](coverage.html) links directly to individual settings. External documentation links open the relevant Jig source online.

This is an interactive design prototype based on [Jig v0.427.0](https://github.com/jig-harness/jig/tree/760af669d64643a486cc4315aa521cc6b83f3087). No agent, service or repository is connected. It never writes to Jig files, runs a command or saves your session. Drafts live in the tab. Export any files you want to keep before leaving or refreshing it. The Jig mark and the [configuration guide](../config.html) open in separate tabs.

## Try a review

1. Open **Review limits**. The repository allows six rounds in the example. Remove its setting and the personal limit of four becomes visible.
2. Add **Cap the entire pull request** and choose three. The simulation assumes a different revision in every round. Open **Try a restart** and set the prior work to two revisions. One remains.
3. Switch between **Repository** and **Personal**. A setting restricted to another destination can be found through search. Press the slash key to search on desktop. On mobile choose **Browse features** or **View draft**.
4. Choose **Start empty** before preparing your own example. Choose a goal, use **Add** and edit the example values. **More files** opens specialized destinations, including the dispatcher and its local overrides.
5. For a list or map, add rows and choose keys, or switch to **Edit YAML** for the setting. The visible controls cover common structures. Use YAML for advanced combinations or alternative shapes.
6. Review any **Checks**. Select **Changes** to compare against your import or an empty starting point. Enable **Explain values** to annotate the generated text. Choose **Export files** and download individual drafts. Files sharing a name can receive a number from the browser. Always check the full destination path.

## Share a setting

Open **How it works** on a setting and copy its **Link to this setting** address. The fragment contains the destination and setting name only. The recipient needs a copy of the builder and can append the fragment to their local index page. No configuration values travel with the link.

- [Repository issue tracker](index.html#repo/issue_tracker.adapter)
- [Personal review limit](index.html#local/drive.max_rounds)
- [Dispatcher accounts](index.html#machine/accounts)
- [Merge policy](index.html#repo/pull_requests.merge.mode)
- [Decision policy](index.html#repo/autonomy.level)

## Scope and limits

The snapshot indexes the entries in the [audit schema](https://github.com/jig-harness/jig/blob/760af669d64643a486cc4315aa521cc6b83f3087/plugin/skills/audit/config-schema.yaml), including deprecated settings. Supplemental entries cover personal and host files, policy documents and the environment. Some controls work in more than one file. Retired settings, managed settings and run variables appear as reference material. Nested values belong to their parent control. For scope-specific details see the [field index](coverage.html).

The preview combines personal defaults and repository settings or dispatcher settings and selected host overrides. It checks shapes and selected dependencies. It cannot verify external class files, branch-specific policy, permissions, filesystem paths, credentials, command availability, current identities, environment values, runtime timing or flag overrides. Always verify drafts with the owning Jig command and [configuration reference](https://github.com/jig-harness/jig/blob/760af669d64643a486cc4315aa521cc6b83f3087/plugin/CONFIGURATION.md) before use. Example values belong to the demonstration.

Use synthetic data and credential references only. The builder rejects recognizable sensitive patterns but cannot identify every secret. Import one plain YAML mapping. Export normalizes formatting and replaces original comments. Expand aliases and merge keys first. Unsupported tags, nonfinite numbers and unsafe keys are refused. Recognized settings in another file, managed settings and unknown keys in strict sections are refused. Unknown entries in permissive repository and personal sections are retained by value with a warning. A failed import keeps the previous draft.

## Verification and dependencies

From this directory, run `node verify-engine.cjs` to check annotated and plain YAML round trips, field constraints and layer interactions. This check uses the bundled [js-yaml](../../../../lib/vendor/js-yaml.LICENSE) and browser engine and requires no network calls. The interface uses the original Jig mark and [Manrope](../font-LICENSE.txt).

## Regenerate the snapshot

The [generator](build-catalog.mjs) reads the configuration manual and audit schema from the pinned release via Git. To regenerate, use the repository’s pinned Bun and a checkout with commit `760af669d64643a486cc4315aa521cc6b83f3087` in its history. A shallow checkout can still open the pages. From the repository root, run

```sh
bun design/prototypes/relay-website/builder/build-catalog.mjs
bun design/prototypes/relay-website/builder/build-catalog.mjs --check
```

The first command writes `generated/catalog.js` and `index.html`. The second checks that both files match their sources. Edit [the template](index.html.in) for markup changes. The generator inserts the repository’s vendored parser and its license so a local file can parse drafts without a server or a network request. The builder, field index and site search read the same catalog.

Before targeting another release, review the manual’s table layout and source anchors, supplemental settings, field shapes, file restrictions, descriptions and examples. Update the version, revision and table ranges together, regenerate, then repeat the [handoff checks](../README.md#check-the-handoff) and [browser review](../../relay-website.scorecard.md).
