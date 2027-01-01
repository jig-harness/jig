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
import { readmeOpening } from "./data/readme.ts";
import { SITE_ORIGIN } from "./origin.ts";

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
      "Jig as a software factory: the line every work item travels, the hub that can start the work, and the scaffolding it stands on.",
    title: "Software factory",
    note: "the line, the step with a hub, the design pipeline, the scaffolding and the learning loop",
  },
  {
    slug: "adopt",
    summary:
      "How to adopt Jig: set up the plugin and run a first audit, follow the guide for an existing repository or a new project, and the plugin's reference.",
    title: "Adopt",
    note: "installing Jig, the adoption guides, and installing, configuring and extending the plugin",
  },
];

/** Where an agent asked to set Jig up in a repository begins. */
const START_PAGE: Link = {
  title: "Install Jig",
  route: "/adopt/",
  note: "the prompt an agent follows to set Jig up in a repository with its person, the install commands, and the first audit",
};

/** Pages that belong to no section's file, listed in the root index. */
const ROOT_PAGES: readonly Link[] = [
  {
    title: "Dashboard",
    route: "/dashboard/",
    note: "what a team does in the hub's dashboard, with a live version on sample data for a browser",
  },
  {
    title: "Security",
    route: "/security/",
    note: "for a head of information security: where code, credentials and records go, what an agent can reach, what happens with hostile text in an issue, and who may do what",
  },
  {
    title: "Docs",
    route: "/docs/",
    note: "every document by what you want to do, and the reference by kind",
  },
  {
    title: "What Jig includes",
    route: "/features/",
    note: "what a team can run, install or copy from Jig today, and what is on the roadmap",
  },
  {
    title: "What's new",
    route: "/whats-new/",
    note: "what changed in each part of Jig, the latest releases you can install, and the open roadmap",
  },
  {
    title: "Earlier releases",
    route: "/whats-new/earlier/",
    note: "the notes of every release before the latest ones",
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
      title: "How it works",
      route: "/factory/",
      note: "several changes on their way at once, what comes before a change, what the agents share, and how a missed mistake becomes a check",
    },
    {
      title: "Why Jig",
      route: "/factory/why/",
      note: "why changes by agents pile up at the review, what Jig does about it, what people stay accountable for, what Jig does not solve, when to wait and how to start",
    },
    {
      title: "The line",
      route: "/factory/line/",
      note: "the stations every change passes from pickup to follow-up: what arrives at each, what it hands on and who acts",
    },
    {
      title: "Safeguards",
      route: "/factory/safeguards/",
      note: "the mistakes an agent can make and which program, agent or person catches each, what a hub adds, and the practices a team can adopt against them",
    },
    {
      title: "With a hub",
      route: "/factory/unattended/",
      note: "a server the team runs starts the work: which issue starts next, what happens when a machine disappears, and what stays with a person",
    },
    {
      title: "Architecture",
      route: "/factory/architecture/",
      note: "what runs where in your session and with a hub, what each part may do, what one issue leaves behind, and what happens when a part is out of reach",
    },
    {
      title: "Models and learning",
      route: "/models-and-learning/",
      note: "how a repository's rules choose a level of model for each issue, what happens when an account runs out, how models are compared, and how a mistake becomes a rule a person approved",
    },
    {
      title: "How it works, in full",
      route: "/docs/how-it-works/",
      note: "the exact rules: the stations, what a hub starts and never does, deciding what to build, the scaffolding, the learning loop, and what stays with a person",
    },
    {
      title: "Tests and proofs",
      route: "/docs/evidence/",
      note: "the tests, proofs and documents that hold what the pages on architecture, safeguards and security say",
    },
  ],
  adopt: [
    {
      title: "Install Jig",
      route: "/adopt/",
      note: "the commands for Claude Code and Codex, a prompt for your agent, and what the audit does and reports",
    },
    {
      title: "Adopt Jig in an existing repository",
      route: "/adopt/existing/",
      note: "choose a profile, run the audit, then add one module at a time",
    },
    {
      title: "Adopt Jig in a new project",
      route: "/adopt/greenfield/",
      note: "the kickoff phase by phase, and the module that takes over after each",
    },
    {
      title: "Plugin guide",
      route: "/adopt/plugin/",
      note: "requirements, installing, the drive loop, Codex notes, updating, where it works and troubleshooting",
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

/** README's headline and what Jig is, as the root file's summary and opening. */
export function readmeLead(readme: string): { summary: string; intro: string } {
  const { headline, statement, available } = readmeOpening(readme);
  return {
    summary: plain(headline).replace(/\.$/, ""),
    intro: plain(`${statement} ${available}`),
  };
}

/** The root index: what Jig is, and a link to each section's file. */
export function rootFile(summary: string, intro: string): LlmsFile {
  return {
    title: "Jig Harness",
    summary,
    intro: `${intro} An agent asked to set Jig up in a repository starts with the page under Start here. Each section below has its own llms.txt listing its pages. Every page is also served as Markdown, at its address with index.md added or to a request that asks for text/markdown.`,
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
