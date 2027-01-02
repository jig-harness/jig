// Scope: the text of the minimal launcher's files, carried inside the harness
// so an install can write them without reading the plugin. Each file is its
// own import as text, and a test compares the list with the launcher's import
// closure.
import * as files from "../../../plugin/runtime/standalone-harness-files.ts" with {
  type: "text",
};
import * as list from "../../../plugin/runtime/standalone-harness-list.ts" with {
  type: "text",
};
import * as release from "../../../plugin/runtime/standalone-harness-release.ts" with {
  type: "text",
};
import * as session from "../../../plugin/runtime/standalone-harness-session.ts" with {
  type: "text",
};
import * as upgrade from "../../../plugin/runtime/standalone-harness-upgrade.ts" with {
  type: "text",
};
import * as dispatcher from "../../../plugin/runtime/standalone-dispatcher.ts" with {
  type: "text",
};
import * as launcher from "../../../plugin/runtime/standalone-harness.ts" with {
  type: "text",
};
import * as bunfig from "../../../plugin/runtime/bunfig.toml" with {
  type: "text",
};
import * as port from "../../../plugin/shared/agent-harness/port.ts" with {
  type: "text",
};
import * as jigHome from "../../../plugin/shared/jig-home.ts" with {
  type: "text",
};
import * as skillPluginRoot from "../../../plugin/shared/skill-plugin-root.ts" with {
  type: "text",
};
import * as outcome from "../../../plugin/shared/outcome.ts" with {
  type: "text",
};
import * as shapes from "../../../plugin/shared/shapes.ts" with {
  type: "text",
};

/** The text a `with { type: "text" }` import gives, which TypeScript types as the module. */
const textOf = (module: unknown): string =>
  (module as unknown as { default: string }).default;

/** Each launcher file by its path under the plugin's parent, as the copy keeps it. */
export const LAUNCHER_SOURCES: Readonly<Record<string, string>> = {
  "plugin/runtime/standalone-harness.ts": textOf(launcher),
  "plugin/runtime/standalone-harness-files.ts": textOf(files),
  "plugin/runtime/standalone-harness-list.ts": textOf(list),
  "plugin/runtime/standalone-harness-release.ts": textOf(release),
  "plugin/runtime/standalone-harness-session.ts": textOf(session),
  "plugin/runtime/standalone-harness-upgrade.ts": textOf(upgrade),
  "plugin/runtime/standalone-dispatcher.ts": textOf(dispatcher),
  "plugin/shared/outcome.ts": textOf(outcome),
  "plugin/shared/shapes.ts": textOf(shapes),
  "plugin/shared/jig-home.ts": textOf(jigHome),
  "plugin/shared/agent-harness/port.ts": textOf(port),
  "plugin/shared/skill-plugin-root.ts": textOf(skillPluginRoot),
  "plugin/runtime/bunfig.toml": textOf(bunfig),
};
