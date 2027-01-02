// Scope: the plugin as a release carries it: its shipped files, with the
// version and the commit of this build written in. `main` keeps a
// development version in both manifests, so a copy taken from there never
// looks like a published one.
//
//   bun tools/packages/release/plugin.ts <new directory>
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { cli } from "../../../lib/cli.ts";
import {
  type Build,
  versionOf,
} from "../../../packages/protocol/src/build-identity.ts";
import {
  ChannelError,
  PLUGIN_DIR,
  writeWorkingArtifact,
} from "../../plugin/artifact.ts";
import { checkoutBuild } from "./identity.ts";

/** The manifests the agent tools read the version from, below the plugin's folder. */
export const PLUGIN_MANIFESTS = [
  ".claude-plugin/plugin.json",
  ".codex-plugin/plugin.json",
] as const;
/** What the built plugin says of itself, beside the version in its manifests. */
export const BUILD_FILE = "runtime/build.json";

const VERSION_LINE = /^( {2}"version": )"[^"\n]*"/gm;

/** A manifest's text with `version` in place of its own; nothing else changes. */
export function withVersion(text: string, version: string): string {
  if (text.match(VERSION_LINE)?.length !== 1)
    throw new ChannelError("a plugin manifest does not hold one version");
  return text.replace(
    VERSION_LINE,
    (_, key: string) => `${key}${JSON.stringify(version)}`,
  );
}

export const buildFileText = (build: Build): string =>
  `${JSON.stringify(
    {
      version: versionOf(build),
      commit: build.commit,
      changed: build.changed,
    },
    null,
    2,
  )}\n`;

/** Writes `build` into the plugin folder at `root`, a copy made for this release. */
export function stampPlugin(root: string, build: Build): void {
  for (const manifest of PLUGIN_MANIFESTS) {
    const path = join(root, manifest);
    writeFileSync(
      path,
      withVersion(readFileSync(path, "utf8"), versionOf(build)),
    );
  }
  writeFileSync(join(root, BUILD_FILE), buildFileText(build), { mode: 0o644 });
}

/** Writes the plugin and its marketplace files as this build's into `out`; returns the plugin's own folder. */
export function buildPlugin(
  root: string,
  out: string,
  build: Build = checkoutBuild(root),
): string {
  writeWorkingArtifact(root, out);
  const plugin = join(out, PLUGIN_DIR);
  stampPlugin(plugin, build);
  return plugin;
}

if (import.meta.main)
  cli(() => {
    const [out, ...rest] = process.argv.slice(2);
    if (out === undefined || rest.length > 0)
      throw new ChannelError(
        "usage: bun tools/packages/release/plugin.ts <new directory>",
      );
    if (existsSync(out))
      throw new ChannelError(`${out} exists; name a directory that does not`);
    const root = resolve(import.meta.dir, "../../..");
    console.log(buildPlugin(root, resolve(out)));
    return 0;
  });
