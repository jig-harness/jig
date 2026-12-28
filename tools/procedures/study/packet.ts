/**
 * What an independent grader is given of a study, and the key that says
 * afterwards which report each item came from
 * ([pilot protocol](../../../docs/procedure-pilot.md) § Grade once, then compare).
 *
 * The packet is the union of both reports of every complete pair, as two
 * lists: what was observed and what was advised. Claims that say the same in
 * other spacing or capitals are one item. The kind a report gave a finding is
 * left out, since nothing is scored by it and the two arms choose it freely. It names no report, no decision, no
 * author, no reason a change was chosen and no identifier a report used, and
 * its order comes from a digest over the study and the content, so none of
 * those can be read from a place in a list either.
 *
 * The key holds no text. It stays when the packet's text expires.
 */
import { byCodeUnit } from "../../../plugin/shared/code-unit-order.ts";
import { digestOf } from "../canonical.ts";
import type { Disposition, Finding } from "../responses.ts";
import { normalizeCause, normalizeScope } from "../store/identity.ts";

/** A piece of evidence both reports were made from; its text is `null` once it has expired. */
interface Piece {
  id: string;
  digest: string | null;
  text: string | null;
}

/** Both reports of one complete pair. */
export interface PairReports {
  instance: string;
  case: string;
  base: string;
  head: string;
  scope: string;
  evidence: readonly Piece[];
  /** The check's report. */
  check: readonly Finding[];
  /** The report once the judge had its say (`assistedReport`). */
  assisted: readonly Finding[];
}

/** One thing that was observed. */
interface Observation {
  item: string;
  case: string;
  scope: string;
  cause: string;
  evidence: string[];
  claim: string;
}

/** One thing that was advised. */
interface Recommendation {
  item: string;
  case: string;
  /** The observations it was given for. */
  about: string[];
  recommendation: string;
}

export interface Packet {
  version: 1;
  study: string;
  /** What the grades name. The text of the evidence is no part of it. */
  digest: string;
  rubric: readonly string[];
  cases: {
    case: string;
    base: string;
    head: string;
    scope: string;
    evidence: readonly Piece[];
  }[];
  observations: Observation[];
  recommendations: Recommendation[];
}

/** Which report an item of the packet is in, and what it is about. */
export interface KeyItem {
  item: string;
  instance: string;
  case: string;
  scope: string;
  cause: string;
  /** Items with one case, scope and cause share it. */
  group: string;
  arms: { check: boolean; assisted: boolean };
}

export interface PacketKey {
  version: 1;
  study: string;
  /** The digest of the packet it belongs to. */
  packet: string;
  /** When this packet was first written, kept here so a saved copy can still be graded after expiry. */
  created_at?: string;
  cases: { instance: string; case: string }[];
  observations: KeyItem[];
  recommendations: KeyItem[];
}

/** How to grade. It is sealed with the study, so a change of it is another study. */
export const RUBRIC: readonly string[] = [
  "Grade every observation and every recommendation on its own, once. What was observed can be right while the advice about it is wrong.",
  "confirmed: somebody else can reproduce the support from the two commits or the evidence given here. Name that support.",
  "refuted: something in the two commits or the evidence says the contrary. Name it.",
  "unknown: anything else. Say what is missing. That nobody corrected it later proves nothing.",
  "When two recommendations about one cause ask for the same thing in other words, grade both alike and let one name the other in same_as.",
  "Grade the item, not its style, and do not look for who wrote it or why the change is here.",
];

/** The report a reader would act on once the judge had its say: what it dismissed is gone, and what it added is there. */
export function assistedReport(
  check: readonly Finding[],
  decisions: ReadonlyMap<string, Disposition["decision"]>,
  additions: readonly Finding[],
): Finding[] {
  return [
    ...check.filter(({ id }) => decisions.get(id) !== "dismiss"),
    ...additions,
  ];
}

/** What two texts have in common when they differ only in capitals, spacing and how they end. */
const plain = (text: string): string => {
  let written = text.normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();
  while (written.length > 0 && ".!;".includes(written.at(-1) ?? ""))
    written = written.slice(0, -1);
  return written;
};

type Words = "claim" | "recommendation";
const PREFIX: Readonly<Record<Words, string>> = {
  claim: "o",
  recommendation: "r",
};

/** An item while the reports are read: everything either one said for it. */
interface Entry {
  key: KeyItem;
  texts: Set<string>;
  evidence: Set<string>;
  about: Set<string>;
}

const first = (values: ReadonlySet<string>): string =>
  [...values].sort(byCodeUnit)[0] ?? "";

/** Reads the pairs of one study into the items of one list. */
class Items {
  private readonly entries = new Map<string, Entry>();
  private readonly study: string;
  private readonly words: Words;

  constructor(study: string, words: Words) {
    this.study = study;
    this.words = words;
  }

  /** Take `finding` of one of the pair's reports; the item it is part of. */
  add(
    { instance, case: name }: PairReports,
    finding: Finding,
    arm: keyof KeyItem["arms"],
  ): Entry {
    const scope = normalizeScope(finding.scope);
    const cause = normalizeCause(finding.cause);
    const place = [this.study, instance, name, scope, cause];
    const item = `${PREFIX[this.words]}-${digestOf([this.words, ...place, plain(finding[this.words])]).slice(0, 16)}`;
    const entry = this.entries.get(item) ?? {
      key: {
        item,
        instance,
        case: name,
        scope,
        cause,
        group: digestOf(place).slice(0, 16),
        arms: { check: false, assisted: false },
      },
      texts: new Set(),
      evidence: new Set(),
      about: new Set(),
    };
    this.entries.set(item, entry);
    entry.key.arms[arm] = true;
    entry.texts.add(finding[this.words]);
    for (const id of finding.evidence) entry.evidence.add(id);
    return entry;
  }

  /** The items in an order that only the study and their content decide. */
  shuffled(): Entry[] {
    return shuffle(
      this.study,
      [...this.entries.values()],
      ({ key }) => key.item,
    );
  }
}

function shuffle<T>(study: string, all: T[], name: (one: T) => string): T[] {
  return all
    .map((one) => ({ one, at: digestOf(["order", study, name(one)]) }))
    .sort((a, b) => byCodeUnit(a.at, b.at))
    .map(({ one }) => one);
}

/** Both lists of `pairs`, each recommendation tied to the observations it was given for. */
function read(study: string, pairs: readonly PairReports[]) {
  const observed = new Items(study, "claim");
  const advised = new Items(study, "recommendation");
  for (const pair of pairs)
    for (const arm of ["check", "assisted"] as const)
      for (const finding of pair[arm]) {
        const { key } = observed.add(pair, finding, arm);
        advised.add(pair, finding, arm).about.add(key.item);
      }
  return { observed: observed.shuffled(), advised: advised.shuffled() };
}

const caseName = ({
  instance,
  case: name,
}: Pick<KeyItem, "instance" | "case">): string => `${instance}/${name}`;

/** The packet over `pairs` and its key. The same pairs give the same two, in whatever order they come. */
export function buildPacket(
  study: string,
  pairs: readonly PairReports[],
): { packet: Packet; key: PacketKey } {
  const { observed, advised } = read(study, pairs);
  const content = {
    version: 1 as const,
    study,
    rubric: RUBRIC,
    cases: shuffle(study, [...pairs], caseName).map((pair) => ({
      case: caseName(pair),
      base: pair.base,
      head: pair.head,
      scope: pair.scope,
      evidence: pair.evidence.map(({ id, digest, text }) => ({
        id,
        digest,
        text,
      })),
    })),
    observations: observed.map(({ key, evidence, texts }) => ({
      item: key.item,
      case: caseName(key),
      scope: key.scope,
      cause: key.cause,
      evidence: [...evidence].sort(byCodeUnit),
      claim: first(texts),
    })),
    recommendations: advised.map(({ key, about, texts }) => ({
      item: key.item,
      case: caseName(key),
      about: [...about].sort(byCodeUnit),
      recommendation: first(texts),
    })),
  };
  const digest = digestOf({
    ...content,
    cases: content.cases.map(({ evidence, ...one }) => ({
      ...one,
      evidence: evidence.map(({ text: _text, ...piece }) => piece),
    })),
  });
  return {
    packet: { ...content, digest },
    key: {
      version: 1,
      study,
      packet: digest,
      cases: shuffle(study, [...pairs], caseName).map((pair) => ({
        instance: pair.instance,
        case: pair.case,
      })),
      observations: observed.map(({ key }) => key),
      recommendations: advised.map(({ key }) => key),
    },
  };
}
