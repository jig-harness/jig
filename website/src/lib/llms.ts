/**
 * The site's `llms.txt` files, for coding agents that read text rather than
 * pages (https://llmstxt.org): a root index and one file per section, each a
 * title, a one-line summary and a list of links with a line on each page.
 *
 * Lists of modules, skills and principles come from the parsers; the few
 * fixed pages of a section, its overview among them, are named here with the
 * description their page carries. Every link is checked against the built site (`check-links.ts`).
 * The glossary is not included: it is large, and most of it is not about Jig.
 */
import { plain } from "./data/modules.ts";
import { SITE_ORIGIN } from "./origin.ts";
import { paragraphs } from "./source.ts";

export interface Link {
  title: string;
  /** A route on the site, `/modules/M2/`. */
  route: string;
  note: string;
}

export interface LlmsFile {
  title: string;
  summary: string;
  /** Plain paragraphs after the summary. */
  intro?: string;
  groups: { heading: string; links: Link[] }[];
}

/** One entry in the root index: a section and what its own file lists. */
export interface SectionEntry {
  /** `modules`: the file is `/modules/llms.txt`. */
  slug: string;
  title: string;
  /** The section file's own summary line. */
  summary: string;
  /** The root index's line on it. */
  note: string;
}

export const SECTIONS: readonly SectionEntry[] = [
  {
    slug: "modules",
    summary:
      "Jig's practice modules: each states one practice, with three levels, mappings per ecosystem and audit criteria.",
    title: "Modules",
    note: "the practices, each with its three levels, mappings and criteria",
  },
  {
    slug: "skills",
    summary: "The skills and agent of the Jig plugin, and what each does.",
    title: "Skills",
    note: "the plugin's skills and agent, and what each runs",
  },
  {
    slug: "principles",
    summary: "The principles behind every Jig module.",
    title: "Principles",
    note: "the principles behind every module",
  },
  {
    slug: "factory",
    summary:
      "Jig as a software factory: the line every work item travels, the dispatcher that keeps it moving, and the scaffolding it stands on.",
    title: "Software factory",
    note: "the line, the dispatcher, the design pipeline, the scaffolding and the learning loop",
  },
  {
    slug: "adopt",
    summary:
      "How to adopt Jig: set up the plugin and run a first audit, follow the guide for an existing repository or a new project, and the plugin's reference.",
    title: "Adopt",
    note: "getting started, the adoption guides, and installing, configuring and extending the plugin",
  },
];

/** Where an agent asked to set Jig up in a repository begins. */
const START_PAGE: Link = {
  title: "Get started with Jig",
  route: "/adopt/",
  note: "the steps an agent follows to set Jig up in a repository with its person, and the first audit",
};

/** Pages that belong to no section's file, listed in the root index. */
const ROOT_PAGES: readonly Link[] = [
  {
    title: "What you get",
    route: "/features/",
    note: "what a team can run, install or copy from Jig today, and what is on the roadmap",
  },
  {
    title: "What's new",
    route: "/whats-new/",
    note: "every release of the jig plugin, and the open roadmap",
  },
  {
    title: "Code statistics",
    route: "/stats/",
    note: "what Jig's own repository is made of, by area, kind, language and module, counted by the code-stats skill at the commit the site was built from",
  },
];

/** The pages of each section that are not one-per-module, skill or principle. */
export const FIXED_PAGES: Readonly<Record<string, readonly Link[]>> = {
  modules: [
    {
      title: "The module map",
      route: "/modules/",
      note: "every module, its three levels, and how much of them each profile needs",
    },
  ],
  skills: [
    {
      title: "Skills",
      route: "/skills/",
      note: "the skills that run Jig's modules for you, and the stations no skill runs",
    },
  ],
  principles: [
    {
      title: "Principles",
      route: "/principles/",
      note: "the principles behind every module",
    },
  ],
  factory: [
    {
      title: "Jig as a software factory",
      route: "/factory/",
      note: "the line every work item travels, what keeps it moving with nobody at the keyboard, and the scaffolding every station stands on",
    },
    {
      title: "Architecture",
      route: "/factory/architecture/",
      note: "what runs where in your session and with a hub, one issue's journey, how one machine wins a piece of work, who may do what, and what happens when contact is lost",
    },
    {
      title: "The line",
      route: "/factory/line/",
      note: "the stations one work item passes from pickup to follow-up, who runs each and what each hands on, and the pull-request loop they run",
    },
    {
      title: "With nobody at the keyboard",
      route: "/factory/unattended/",
      note: "the dispatcher: what it starts every few minutes, what reaches a person, the outcome log and its dashboard, accounts and their usage limits, and what it never does",
    },
    {
      title: "Deciding what to build",
      route: "/factory/design/",
      note: "the feature pipeline, from research to an epic of planned work items",
    },
    {
      title: "What it stands on",
      route: "/factory/scaffolding/",
      note: "the jobs a repository's scaffolding does, the modules that build each, and what Jig provides",
    },
    {
      title: "The loop that sharpens it",
      route: "/factory/learning-loop/",
      note: "how a miss a station should have caught becomes a proven check",
    },
  ],
  adopt: [
    {
      title: "Get started with Jig",
      route: "/adopt/",
      note: "hand the setup to your agent, or do it yourself: from nothing installed to a first audit",
    },
    {
      title: "Adopt Jig in an existing repository",
      route: "/adopt/existing/",
      note: "decide how far to go, then climb one rung at a time: the audit, the ladder and the profiles",
    },
    {
      title: "Adopt Jig in a new project",
      route: "/adopt/greenfield/",
      note: "run the kickoff, and hand each phase to the module that governs it",
    },
    {
      title: "The jig plugin",
      route: "/adopt/plugin/",
      note: "the plugin once installed: the drive loop, Codex notes, updating, where it works and troubleshooting",
    },
    {
      title: "Configuration",
      route: "/adopt/configuration/",
      note: "every field of a repository's Jig configuration, and the layers it is read from",
    },
    {
      title: "Extending and adapting Jig",
      route: "/adopt/extending/",
      note: "what a repository adapts with a value, a command of its own or an implementation in Jig",
    },
    {
      title: "Where the model is in the loop",
      route: "/adopt/mechanisms/",
      note: "which parts are scripts with no model in them and which are a model deciding, who owns each record, and who notices a failure",
    },
  ],
};

/** The line on each factory page, by its route, which the overview lists too. */
export const FACTORY_PAGE_NOTES: Readonly<Record<string, string>> =
  Object.fromEntries((FIXED_PAGES.factory ?? []).map((l) => [l.route, l.note]));

/** The file's route: `/llms.txt`, or `/modules/llms.txt` for a section. */
const llmsRoute = (slug?: string): string =>
  slug ? `/${slug}/llms.txt` : "/llms.txt";

/** A page's link is its Markdown twin (`/modules/M2/` -> `.../index.md`); a file is itself. */
const url = (route: string): string =>
  `${SITE_ORIGIN}${route.endsWith("/") ? `${route}index.md` : route}`;

const item = (l: Link): string =>
  `- [${l.title}](${url(l.route)})${l.note ? `: ${l.note}` : ""}`;

/** The Markdown text of a file. */
export function render(file: LlmsFile): string {
  const out = [`# ${file.title}`, "", `> ${file.summary}`];
  if (file.intro) out.push("", file.intro);
  for (const g of file.groups)
    out.push("", `## ${g.heading}`, "", ...g.links.map(item));
  return `${out.join("\n")}\n`;
}

/** README's bold tagline and the paragraph before it, which says what Jig is. */
export function readmeLead(readme: string): { summary: string; intro: string } {
  const tagline = /^\*\*(.+?)\*\*\s*$/m.exec(readme)?.[1] ?? "Jig";
  const before = readme
    .slice(0, readme.indexOf(tagline))
    .replace(/\*\*\s*$/, "");
  const statement =
    paragraphs(before)
      .filter((p) => !/^!\[/.test(p))
      .at(-1)
      ?.replace(/\s*\n\s*/g, " ") ?? "";
  return {
    summary: plain(tagline).replace(/\.$/, ""),
    intro: plain(statement),
  };
}

/** The root index: what Jig is, and a link to each section's file. */
export function rootFile(summary: string, intro: string): LlmsFile {
  return {
    title: "Jig Harness",
    summary,
    intro: `${intro} An agent asked to set Jig up in a repository starts with the getting-started page under Start here. Each section below has its own llms.txt listing its pages. Every page is also served as Markdown, at its address with index.md added or to a request that asks for text/markdown.`,
    groups: [
      { heading: "Start here", links: [START_PAGE] },
      {
        heading: "Sections",
        links: SECTIONS.map((s) => ({
          title: s.title,
          route: llmsRoute(s.slug),
          note: s.note,
        })),
      },
      { heading: "Pages", links: [...ROOT_PAGES] },
    ],
  };
}
