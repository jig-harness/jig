import { defineCollection } from "astro:content";
import { glob } from "astro/loaders";

// The installable version's skills and agents (lib/repository.ts). An entry's
// id is its repository path without `.md`, case kept.
const docs = defineCollection({
  loader: glob({
    base: import.meta.env.JIG_INSTALLABLE?.root ?? "..",
    pattern: [
      "plugin/skills/*/SKILL.md",
      "plugin/skills/*/README.md",
      "plugin/agents/*.md",
    ],
    generateId: ({ entry }) => entry.replace(/\.md$/, ""),
  }),
});

export const collections = { docs };
