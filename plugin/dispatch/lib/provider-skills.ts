import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { swallow } from "../../shared/errors.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import {
  materializeProviderPinFiles,
  operatorProfileFile,
  pruneProviderSkills,
} from "./provider-transcripts.ts";

export const MANAGED_SKILL_MARKER = "\n<!-- jig-provider-skill -->\n";
const installedSkills = resolve(import.meta.dir, "../../skills");

/**
 * Install discoverable skill definitions in a claimed harness profile.
 * The installed plugin remains the source of scripts, references and shared
 * modules, so the copy tells the agent where to resolve relative paths.
 */
export function materializeProviderSkills(
  configDir: string,
  skillDirectory: string,
): Outcome<void, "skills"> {
  const files: Record<string, string> = {};
  const current = new Set<string>();
  try {
    for (const entry of readdirSync(installedSkills, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const directory = join(installedSkills, entry.name);
      const source = join(directory, "SKILL.md");
      const content = readFileSync(source, "utf8");
      const frontmatter = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(content)?.[0];
      if (frontmatter === undefined)
        return failed(
          "skills",
          `malformed frontmatter in installed skill ${entry.name}/SKILL.md`,
        );
      const location =
        `\nResolve this skill's paths relative to its installed directory, ${JSON.stringify(directory)}. ` +
        `Use that directory for \`\${CLAUDE_SKILL_DIR}\`.\n`;
      files[`${skillDirectory}/${entry.name}/SKILL.md`] =
        frontmatter +
        MANAGED_SKILL_MARKER +
        location +
        content.slice(frontmatter.length);
      current.add(entry.name);
    }
    if (current.size === 0)
      return failed("skills", "the installed plugin has no skill definitions");
    const kept = operatorProfileFile(
      configDir,
      Object.keys(files),
      MANAGED_SKILL_MARKER,
    );
    if (kept !== null)
      return failed(
        "skills",
        `${kept} in the claimed profile is not Jig's own definition; move or rename it, since Jig does not replace it`,
      );
    if (!materializeProviderPinFiles(configDir, files))
      return failed(
        "skills",
        "skill definitions could not be written to the claimed profile",
      );
    if (
      !pruneProviderSkills(
        configDir,
        skillDirectory,
        current,
        MANAGED_SKILL_MARKER,
      )
    )
      return failed(
        "skills",
        "obsolete skill definitions could not be removed from the claimed profile",
      );
    return ok(undefined);
  } catch (error) {
    swallow(error, "installed skill definitions could not be read");
    return failed("skills", "installed skill definitions could not be read");
  }
}
