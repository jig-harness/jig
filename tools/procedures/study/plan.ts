/**
 * What a study is: every input that decides which evidence is gathered and
 * how it is read, as one value that names no place on this machine and no
 * value that may not leave it. Its digest is what every case of the study is
 * frozen under, so evidence of one study is never another's.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { digestOf, sha256 } from "../canonical.ts";
import { SETTING_MAP } from "../pilot/settings-map.ts";
import type { EvidenceReader } from "../readers.ts";
import type { ResolvedProcedure } from "../resolve/types.ts";
import { PROMPT_DIGEST } from "../prompt.ts";
import { policyDigest, type SanitizePolicy } from "../sanitize.ts";
import { RUBRIC } from "./packet.ts";
import type { Selection } from "./select.ts";
import { departures, type Study } from "./study-file.ts";

/** The protocol a study follows, which is sealed with it. */
export const PROTOCOL = "docs/procedure-pilot.md";
const PROTOCOL_FILE = join(import.meta.dir, "../../..", PROTOCOL);

const digestOfFile = (path: string): string => sha256(readFileSync(path));

/** The map of the probed settings, its trusted programs by their content. */
const settingsDigest = (): string =>
  digestOf(
    SETTING_MAP.map(({ consumer, ...setting }) => ({
      ...setting,
      consumer:
        consumer === null
          ? null
          : { ...consumer, adapter: digestOfFile(consumer.adapter) },
    })),
  );

/** What the host gives a study, without saying where: the runner that was verified, and each procedure's route with its price and limits. */
export interface HostAuthority {
  runner: string;
  routes: { instance: string; binding: string }[];
}

export interface Plan {
  version: 1;
  host: HostAuthority;
  /** Each evidence reader and its version. */
  readers: { name: string; version: string }[];
  protocol: string;
  rubric: string;
  /** The parts of the study and its procedures that are not the pilot protocol's. */
  departures: string[];
  /** What every request says beside a procedure's own instructions. */
  prompt: string;
  settings: string;
  /** The digest of the archived CI runs; `null` without an archive. */
  archive: string | null;
  sanitizer: string;
  study: Pick<
    Study,
    | "repository"
    | "observed_at"
    | "range"
    | "seed"
    | "sample"
    | "criteria"
    | "run_minutes"
    | "model_knowledge_ends"
    | "grader"
    | "development"
    | "known"
    | "exclude"
  >;
  procedures: {
    instance: string;
    definition: string;
    settings: string;
    inputs: string;
    source: string;
  }[];
  selections: Selection[];
}

export function planOf(
  study: Study,
  procedures: readonly ResolvedProcedure[],
  selections: readonly Selection[],
  archive: unknown,
  policy: SanitizePolicy,
  host: HostAuthority,
  readers: readonly Pick<EvidenceReader, "name" | "version">[],
): Plan {
  return {
    version: 1,
    host,
    readers: readers.map(({ name, version }) => ({ name, version })),
    protocol: digestOfFile(PROTOCOL_FILE),
    rubric: digestOf(RUBRIC),
    departures: departures(study, procedures),
    prompt: PROMPT_DIGEST,
    settings: settingsDigest(),
    archive: archive === null ? null : digestOf(archive),
    sanitizer: policyDigest(policy),
    study: {
      repository: study.repository,
      observed_at: study.observed_at,
      range: study.range,
      seed: study.seed,
      sample: study.sample,
      criteria: study.criteria,
      run_minutes: study.run_minutes,
      model_knowledge_ends: study.model_knowledge_ends,
      grader: study.grader,
      development: study.development,
      known: study.known,
      exclude: study.exclude,
    },
    procedures: procedures.map(({ id, requested, provenance }) => ({
      instance: id,
      definition: provenance.definitionDigest,
      settings: requested.settingsDigest,
      inputs: requested.executableInputsDigest,
      source: provenance.sourceDigest,
    })),
    selections: [...selections],
  };
}

/** What the cases of a plan are frozen under, and their attempts kept under: its digest, cut to a name's length. Another route or runner is another plan, so no study takes up an answer another one was given. */
export const tokenOf = (plan: Plan): string =>
  `s-${digestOf(plan).slice(0, 40)}`;
