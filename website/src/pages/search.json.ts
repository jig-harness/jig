// The search index: pages, modules and their levels, the factory's stations
// and scaffolding jobs, skills and terms. Built at build time; the browser
// filters it (scripts/header.ts).
import { REFERENCE, stationHref } from "../lib/factory-anchors.ts";
import {
  factory,
  features,
  glossary,
  moduleDoc,
  modules,
  readme,
  skills,
} from "../lib/data/index.ts";
import {
  type Actor,
  jobsByModule,
  partOf,
  stationLabel,
} from "../lib/data/factory.ts";
import { LEVEL_NAME, LEVELS } from "../lib/data/modules.ts";
import { protocolChapters } from "../lib/protocol-source.ts";
import type { SearchEntry } from "../lib/search.ts";
import { headingId } from "../lib/source.ts";

const plain = (md: string) =>
  md
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*`_>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
const clip = (s: string, n = 96) =>
  s.length > n ? `${s.slice(0, n - 1).replace(/\s+\S*$/, "")}…` : s;

const JOB_LABEL: Record<string, string> = {
  context: "context",
  guide: "verification · guide",
  catch: "verification · catch",
  knowledge: "knowledge",
  many: "many agents at once",
};

const PAGES: [string, string, string][] = [
  [
    readme().opening.headline.replace(/\.$/, ""),
    "/",
    "home jig overview start issue build check repair review merge in your session with a hub steps",
  ],
  [
    "Docs",
    "/docs/",
    "docs documentation reference index all pages guides llms.txt markdown agent",
  ],
  [
    "What Jig includes",
    "/features/",
    "features what jig includes tooling skills gates audit learning loop reflection change notes changelog tracker configuration",
  ],
  [
    "Dashboard",
    "/dashboard/",
    "dashboard hub live demo sample data try work merge pull requests inbox answer question queue hold stop retry health machines accounts capacity",
  ],
  [
    "Install Jig",
    "/adopt/",
    "get started getting started template upgrade reference shared tooling install claude code codex agent prompt setup jig.yaml configure requirements bun first audit",
  ],
  [
    "Plugin guide",
    "/adopt/plugin/",
    "plugin install requirements configure use a skill drive loop issue pickup codex notes update pin remove where it works troubleshooting release",
  ],
  [
    "Configuration",
    "/adopt/configuration/",
    "configuration layers jig.yaml user repository environment overlay tracker adapter linear",
  ],
  [
    "Extending Jig",
    "/adopt/extending/",
    "extend adapt interface adapter tracker linear jira store reflection notion command hook forge github gitlab ci github actions windows macos linux operating system wsl provider requirements",
  ],
  [
    "Scripts and models",
    "/adopt/mechanisms/",
    "mechanisms deterministic reasoned model script boundary ledger marker receipt outcome log drive pass implementer arbiter audit probe judgement failure",
  ],
  [
    "Adopt Jig in an existing repository",
    "/adopt/existing/",
    "brownfield audit ladder profile order grandfathering coverage gate",
  ],
  [
    "Adopt Jig in a new project",
    "/adopt/greenfield/",
    "kickoff phases new project",
  ],
  [
    "How it works: many changes at once",
    "/factory/",
    "software factory overview lanes changes agents parallel share instructions checks knowledge before after merge learning loop",
  ],
  [
    "Architecture: what runs where, and who decides",
    "/factory/architecture/",
    "architecture hub server session machine worker publisher viewer administrator lease claim credentials records merge request offline outage",
  ],
  [
    "Security: where your code goes, and what an agent can reach",
    "/security/",
    "security ciso data credentials tokens secrets isolation sandbox prompt injection hostile issue provider privacy retention audit log encryption backup single sign-on sbom vulnerability report supply chain",
  ],
  [
    "Models and learning: which model does which work",
    "/models-and-learning/",
    "model choice routing level tier simple standard complex effort claude codex sonnet opus account usage limit cost price spend cap rounds compare performance learning mistake rule check reflection withdraw",
  ],
  [
    "Why Jig: agents write faster than people can review",
    "/factory/why/",
    "why review backlog pull requests pile accountable limits not solve when to wait support contract single sign-on start small audit",
  ],
  [
    "The line",
    "/factory/line/",
    "line execution work item pull request loop pick up build open drive repair merge follow up stations rails",
  ],
  [
    "Safeguards: where an agent's mistake is caught",
    "/factory/safeguards/",
    "safeguards guardrails trust confidence mistake risk control predictable consistent refuse check review person merge limit rounds conflict unattended required tests policy practice module audit",
  ],
  [
    "With a hub: work that starts by itself",
    "/factory/unattended/",
    "hub server machine unattended nobody at the keyboard pickup review round repair follow-up inbox queue merge health notification phone dashboard account usage limit reserve lease isolated agent publisher webhook",
  ],
  [
    "How it works, in full: the exact rules",
    REFERENCE,
    "factory stations rules design planning feature pipeline research requirements prd architecture prototype plan epic scaffolding context verification guides catches knowledge jobs modules learning loop flywheel miss lens reflection platform person",
  ],
  [
    "Tests and proofs behind the architecture",
    "/docs/evidence/",
    "evidence tests proofs formal lease hub architecture",
  ],
  [
    "What's new",
    "/whats-new/",
    "changelog roadmap release version latest next planned",
  ],
  [
    "Earlier releases",
    "/whats-new/earlier/",
    "changelog history old versions release notes archive",
  ],
  [
    "Code statistics",
    "/stats/",
    "code stats statistics lines of code loc size languages modules tests ratio areas kinds",
  ],
  ["All skills", "/skills/", "skills agent index"],
  ["Principles", "/principles/", "principles"],
  ["Glossary", "/glossary/", "glossary terms"],
];

const pageEntries = (): SearchEntry[] =>
  PAGES.map(([label, href, words]) => ({
    kind: "Page",
    label,
    sub: "",
    href,
    key: `${label} ${words}`.toLowerCase(),
  }));

function moduleEntries(): SearchEntry[] {
  const jobs = jobsByModule(factory());
  return modules().flatMap((m) => {
    const jl = (jobs.get(m.id) ?? []).map((j) => JOB_LABEL[j]).join(", ");
    const area = plain(m.area);
    const doc = moduleDoc(m.id);
    return [
      {
        kind: "Module",
        label: `${m.id} ${m.title}`,
        sub: area + (jl ? ` · scaffolding: ${jl}` : ""),
        href: `/modules/${m.id}/`,
        key: `${m.id} ${m.title} ${area} ${jl}`.toLowerCase(),
      },
      ...LEVELS.map((level) => {
        const text = plain(doc.levels[level]);
        return {
          kind: "Level",
          label: `${m.id} ${LEVEL_NAME[level]}`,
          sub: clip(text),
          href: `/modules/${m.id}/#${level}`,
          key: `${m.id} ${LEVEL_NAME[level]} ${m.title} ${text}`.toLowerCase(),
        };
      }),
    ];
  });
}

const actorText = (a: Actor) =>
  a.kind === "todo"
    ? `on the roadmap: ${a.text}`
    : a.kind === "person"
      ? a.mode === "default"
        ? "a person (default)"
        : "a person"
      : a.kind === "tool" && a.mode === "opt-in"
        ? `${a.name} (opt-in)`
        : a.name;

function stationEntries(): SearchEntry[] {
  const f = factory();
  return [...f.pipeline, ...f.line].map((s) => {
    const who = s.actors.map(actorText).join(" · ");
    return {
      kind: "Station",
      label: stationLabel(s),
      sub: who,
      href: stationHref(s.id),
      key: `${partOf(s)} ${s.name} station ${who}`.toLowerCase(),
    };
  });
}

const jobEntries = (): SearchEntry[] =>
  factory().jobs.map((j) => {
    const ver = j.id === "verification";
    return {
      kind: "Scaffolding",
      label: j.name + (ver ? " · guides and catches" : ""),
      sub: clip(plain(j.means)),
      href: `${REFERENCE}#what-it-stands-on`,
      key: `scaffolding ${j.name} ${plain(j.means)}${ver ? " guide guides catch catches" : ""}`.toLowerCase(),
    };
  });

const featureEntries = (): SearchEntry[] =>
  features().features.map((x) => ({
    kind: "Feature",
    label: x.title,
    sub: clip(plain(x.body)),
    href: `/features/#${headingId(x.title)}`,
    key: `${x.title} ${plain(x.body)} ${x.skills.join(" ")} ${x.modules.join(" ")}`.toLowerCase(),
  }));

const skillEntries = (): SearchEntry[] =>
  skills().map((s) => ({
    kind: s.agent ? "Agent" : "Skill",
    label: s.command,
    sub: clip(plain(s.purpose)),
    href: `/skills/${s.name}/`,
    key: `${s.name} ${s.command} ${plain(s.purpose)}`.toLowerCase(),
  }));

const termEntries = (): SearchEntry[] =>
  glossary().map((e) => ({
    kind: "Term",
    label: e.term,
    sub: clip(plain(e.definition)),
    href: `/glossary/#${e.anchor}`,
    key: `${e.term} ${plain(e.definition)}`.toLowerCase(),
  }));

export function GET() {
  const entries = [
    ...pageEntries(),
    {
      kind: "Page",
      label: "The Jig Protocol",
      sub: "",
      href: "/protocol/",
      key: "protocol contracts operating rules",
    },
    ...protocolChapters().map((chapter) => ({
      kind: "Protocol",
      label: chapter.title,
      sub: `Version ${chapter.version} · ${chapter.status}`,
      href: `/protocol/${chapter.chapter}/`,
      key: `${chapter.title} ${chapter.values.map((v) => Object.values(v).join(" ")).join(" ")}`.toLowerCase(),
    })),
    ...moduleEntries(),
    ...stationEntries(),
    ...jobEntries(),
    ...featureEntries(),
    ...skillEntries(),
    ...termEntries(),
  ];
  return new Response(JSON.stringify(entries), {
    headers: { "content-type": "application/json" },
  });
}
