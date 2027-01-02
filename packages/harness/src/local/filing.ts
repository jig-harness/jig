// Scope: what one filing may hold in a repository that a hub manages
// (`OP-WORK-09`). The issue goes into the repository that the checkout's
// repository configures, with a title, a text, labels, a type, a priority, a
// size and a parent, and every issue it names is in that repository. A label
// has to be in the label taxonomy and may not be one that only a person sets
// (`issue_tracker.by_hand_labels`), since such a label starts work. Where the
// configuration does not say which those are, no label is taken. Where the
// issues are kept in another repository, its rules hold beside the checkout's. The
// configuration and the taxonomy are read from the default branch on GitHub:
// whoever files can change the files of the checkout. What cannot be read
// refuses.
import { consumerRoot } from "../../../../plugin/shared/consumer.ts";
import {
  OVERLAY_RELPATH,
  parseConfigText,
  valueAt,
} from "../../../../plugin/shared/config-layers.ts";
import {
  lintTaxonomyText,
  type Taxonomy,
} from "../../../../plugin/shared/taxonomy/taxonomy.ts";
import {
  type TrackerConfig,
  trackerConfigFromBranch,
} from "../../../../plugin/shared/tracker/config.ts";
import {
  parseRef,
  repoFromRemote,
  repoOf,
  slug,
} from "../../../../plugin/shared/tracker/github/refs.ts";
import {
  errorName,
  ok,
  type Outcome,
  type Refusal,
  refuse,
} from "../refusal.ts";
import { fields } from "../shape.ts";
import { declaresLabel } from "../shared/taxonomy/validate.ts";
import { trustedPolicyRemote } from "../shared/pickup/policy-remote.ts";
import type { Filing, FilingStep } from "../shared/tracker/filing.ts";
import { now } from "../time.ts";
import type { Proof } from "./admission.ts";
import type { GitHub } from "./github.ts";
import type { Remote } from "./remotes.ts";

/** How long the reads of the configuration, the taxonomies and the labels may take together. */
const POLICY_MS = 10_000;

/** What the request that creates an issue may set. */
const INPUT = new Set([
  "repositoryId",
  "title",
  "body",
  "labelIds",
  "issueTypeId",
  "issueFields",
  "parentIssueId",
]);

const LABELS = `query JigFilingLabels($ids: [ID!]!) {
  nodes(ids: $ids) { ... on Label { name } }
}`;

/** What the request names, and what the guard proved and reads with. */
export interface FilingPlace {
  readonly repositories: readonly Remote[];
  readonly proofs: readonly Proof[];
  readonly github: GitHub;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** The draft may not be filed as it is. */
const forbidden = (problem: string): Refusal =>
  refuse("effect-forbidden", problem);
/** Whether it may be filed cannot be told. */
const unverified = (problem: string): Refusal =>
  refuse("authority-unverified", problem);

const isSame = (a: string, b: string): boolean =>
  a.toLowerCase() === b.toLowerCase();

/** Why what the filing names is not all in its own repository, or nothing. */
function placeProblem(
  { home, draft, relations }: Filing,
  { repositories }: FilingPlace,
): Refusal | undefined {
  const named = [
    draft.parent ?? [],
    relations.map(({ issue }) => issue),
  ].flat();
  const away = named.find((issue) => {
    const ref = parseRef(issue, repoOf(home));
    return ref === null || !isSame(slug(ref), home);
  });
  if (away !== undefined)
    return forbidden(
      `${away} is not an issue of ${home}; where a hub manages the repository, a parent, a blocker and a related issue have to be in it too`,
    );
  const other = repositories.find(
    ({ owner, name }) => !isSame(`${owner}/${name}`, home),
  );
  return other === undefined
    ? undefined
    : unverified(
        `it names ${other.owner}/${other.name}, which is not the repository the issue is filed in, ${home}`,
      );
}

/** The text of `path` on the default branch of `repository`, null when it has none. */
async function branchFile(
  github: GitHub,
  { owner, name, defaultBranch }: Proof,
  path: string,
  deadlineAt: number,
): Promise<Outcome<string | null>> {
  const where = `${path} on the default branch of ${owner}/${name}`;
  const parts = path.split("/");
  if (parts.some((part) => part === "" || /^\.{1,2}$/.test(part)))
    return unverified(`${path} is no path inside ${owner}/${name}`);
  const answer = await github.get(
    `repos/${owner}/${name}/contents/${parts.map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(defaultBranch)}`,
    deadlineAt,
  );
  if (!answer.ok)
    return answer.isMissing
      ? ok(null)
      : unverified(`${where} could not be read (${answer.reason})`);
  const file = fields(answer.body, "answer");
  const { type, encoding, content, size } = file.ok ? file.value : {};
  const text =
    type === "file" && encoding === "base64" && typeof content === "string"
      ? Buffer.from(content, "base64")
      : undefined;
  return text === undefined || text.length !== size
    ? unverified(`${where} did not arrive whole`)
    : ok(text.toString("utf8"));
}

/** The proof of the repository whose configuration and taxonomy hold for the checkout. */
async function policyRepository({
  proofs,
  cwd,
  env,
}: FilingPlace): Promise<Outcome<Proof>> {
  const remote = await trustedPolicyRemote(consumerRoot(cwd, env));
  if (!remote.ok) return unverified(remote.failure.reason);
  const { url } = remote.value;
  const named = url === null ? null : repoFromRemote(url);
  const proof =
    named === null
      ? undefined
      : proofs.find(({ owner, name }) =>
          isSame(`${owner}/${name}`, slug(named)),
        );
  return proof === undefined
    ? unverified(
        "the checkout has no remote on GitHub whose label taxonomy could be read",
      )
    : ok(proof);
}

/** The tracker settings the repository itself keeps, without the person's own layer. */
function trackerOf(
  text: string | null,
  where: string,
  root: string,
): Outcome<TrackerConfig> {
  try {
    return ok(trackerConfigFromBranch(root, text, { JIG_USER_LAYER: "off" }));
  } catch (error) {
    return unverified(
      `the Jig configuration on the default branch of ${where} cannot be read (${errorName(error)})`,
    );
  }
}

/** What one repository says of labels on its default branch. */
interface LabelRules {
  /** The repository, `owner/name`. */
  readonly where: string;
  /** None when it has no label taxonomy. */
  readonly taxonomy: Taxonomy | undefined;
  /** What only a person sets: labels, or a category's prefix for all of its labels; nothing when it does not say. */
  readonly byHand: readonly string[] | undefined;
}

const BY_HAND_KEY = "issue_tracker.by_hand_labels";

/** The value of `BY_HAND_KEY` in a configuration's text, nothing when it is not set. */
function byHandIn(
  text: string | null,
  where: string,
): Outcome<readonly string[] | undefined> {
  if (text === null) return ok(undefined);
  const wrong = unverified(
    `${BY_HAND_KEY} on the default branch of ${where} is not a list of labels`,
  );
  let value: unknown;
  try {
    value = valueAt(parseConfigText(text, where), BY_HAND_KEY);
  } catch (error) {
    return unverified(`${wrong.reason} (${errorName(error)})`);
  }
  if (value === undefined) return ok(undefined);
  return Array.isArray(value) &&
    value.every((name) => typeof name === "string" && name !== "")
    ? ok(value)
    : wrong;
}

/** What the default branch of `proof` says of labels, its configuration being `config`. */
async function rulesOf(
  github: GitHub,
  proof: Proof,
  config: string | null,
  taxonomy: string,
  deadlineAt: number,
): Promise<Outcome<LabelRules>> {
  const where = `${proof.owner}/${proof.name}`;
  const byHand = byHandIn(config, where);
  if (!byHand.ok) return byHand;
  const file = await branchFile(github, proof, taxonomy, deadlineAt);
  if (!file.ok) return file;
  if (file.value === null)
    return ok({ where, taxonomy: undefined, byHand: byHand.value });
  const read = lintTaxonomyText(file.value).taxonomy;
  return read === null
    ? unverified(
        `the label taxonomy on the default branch of ${where} fails its check`,
      )
    : ok({ where, taxonomy: read, byHand: byHand.value });
}

/** What the default branches say of the labels of a filing in `home`: that of the checkout's repository, and that of the issues' own where it is another one. */
async function policyOf(
  home: string,
  place: FilingPlace,
  deadlineAt: number,
): Promise<Outcome<readonly LabelRules[]>> {
  const { github, proofs, cwd, env } = place;
  const own = await policyRepository(place);
  if (!own.ok) return own;
  const where = `${own.value.owner}/${own.value.name}`;
  const text = await branchFile(github, own.value, OVERLAY_RELPATH, deadlineAt);
  if (!text.ok) return text;
  const tracker = trackerOf(text.value, where, consumerRoot(cwd, env));
  if (!tracker.ok) return tracker;
  const { adapter, github: settings, taxonomy } = tracker.value;
  if (adapter !== "github" || !isSame(settings.repository ?? where, home))
    return unverified(
      `the configuration on the default branch of ${where} does not keep its issues in ${home}`,
    );
  const rules = await rulesOf(
    github,
    own.value,
    text.value,
    taxonomy,
    deadlineAt,
  );
  if (!rules.ok) return rules;
  const other = proofs.find(
    (proof) =>
      proof !== own.value && isSame(`${proof.owner}/${proof.name}`, home),
  );
  if (other === undefined) return ok([rules.value]);
  const config = await branchFile(github, other, OVERLAY_RELPATH, deadlineAt);
  if (!config.ok) return config;
  // Each repository says for itself where its taxonomy is.
  const kept = trackerOf(config.value, home, consumerRoot(cwd, env));
  if (!kept.ok) return kept;
  const theirs = await rulesOf(
    github,
    other,
    config.value,
    kept.value.taxonomy,
    deadlineAt,
  );
  return theirs.ok ? ok([rules.value, theirs.value]) : theirs;
}

/** The names GitHub has for the labels the request sets. */
async function labelNames(
  github: GitHub,
  ids: unknown,
  deadlineAt: number,
): Promise<Outcome<readonly string[]>> {
  if (ids === undefined) return ok([]);
  const called = await github.api.graphql({
    query: LABELS,
    variables: { ids },
    signal: new AbortController().signal,
    deadlineAt,
  });
  const data = called.ok ? fields(called.value, "data") : undefined;
  const nodes = data?.ok === true ? data.value.nodes : undefined;
  const names = (Array.isArray(nodes) ? nodes : []).map((node) => {
    const label = fields(node, "label");
    return label.ok ? label.value.name : undefined;
  });
  return Array.isArray(ids) &&
    names.length === ids.length &&
    names.every((name) => typeof name === "string")
    ? ok(names)
    : unverified("GitHub does not show every label the issue would carry");
}

/** Whether `entry` of the labels set by hand is one of a taxonomy's labels, or the prefix of a category. */
const isNamedIn = (taxonomy: Taxonomy, entry: string): boolean =>
  declaresLabel(taxonomy, entry) ||
  taxonomy.categories.some(({ prefix }) => prefix === entry);

/** Why `label` may not be set by a filing where `rules` hold, or nothing. */
function ruleProblem(
  label: string,
  { where, taxonomy, byHand }: LabelRules,
): Refusal | undefined {
  if (byHand === undefined)
    return forbidden(
      `the configuration on the default branch of ${where} does not say which labels only a person sets, and a hub manages the repository, so an issue takes no label; set ${BY_HAND_KEY} there, to [] when no label starts work`,
    );
  const prefixes = (taxonomy?.categories ?? []).map(({ prefix }) => prefix);
  const isByHand = byHand.some(
    (entry) =>
      isSame(entry, label) ||
      (prefixes.includes(entry) &&
        label.toLowerCase().startsWith(entry.toLowerCase())),
  );
  if (isByHand)
    return forbidden(
      `the label '${label}' is set by hand only, because it starts work or clears an issue for it; take it out of the draft, and a person can add it to the issue`,
    );
  if (taxonomy === undefined || !declaresLabel(taxonomy, label))
    return forbidden(
      `the label '${label}' is not in the label taxonomy on the default branch of ${where}, and a hub manages the repository; take it out of the draft, or add it to the taxonomy when a type, a priority or a size is written as it`,
    );
  // A misspelt entry would leave the label it means free.
  const stray = byHand.find((entry) => !isNamedIn(taxonomy, entry));
  return stray === undefined
    ? undefined
    : forbidden(
        `${BY_HAND_KEY} on the default branch of ${where} names '${stray}', which the label taxonomy there does not have, so an issue takes no label; correct it`,
      );
}

/** Why one of `labels` may not be set by a filing, or nothing: each has to pass the rules of every repository. */
function labelProblem(
  labels: readonly string[],
  policy: readonly LabelRules[],
): Refusal | undefined {
  for (const label of labels)
    for (const rules of policy) {
      const problem = ruleProblem(label, rules);
      if (problem !== undefined) return problem;
    }
  return undefined;
}

/** Why the request that creates the issue may not be sent, or nothing. */
async function creationProblem(
  { home }: Filing,
  input: Readonly<Record<string, unknown>>,
  place: FilingPlace,
): Promise<Refusal | undefined> {
  const extra = Object.keys(input).find((name) => !INPUT.has(name));
  if (extra !== undefined)
    return forbidden(
      `it sets ${extra === "milestoneId" ? "a project" : extra}; where a hub manages the repository, an issue is filed with a title, a text, labels, a type, a priority, a size and a parent alone`,
    );
  const deadlineAt = now() + POLICY_MS;
  const policy = await policyOf(home, place, deadlineAt);
  if (!policy.ok) return policy;
  const labels = await labelNames(place.github, input.labelIds, deadlineAt);
  return labels.ok ? labelProblem(labels.value, policy.value) : labels;
}

/** Why a step of a filing may not be sent to a repository that a hub manages, or nothing when it may. */
export async function filingProblem(
  { filing, input }: FilingStep,
  place: FilingPlace,
): Promise<Refusal | undefined> {
  const problem =
    placeProblem(filing, place) ??
    (input === undefined
      ? undefined
      : await creationProblem(filing, input, place));
  if (problem?.code === "effect-forbidden") filing.refusal = problem.reason;
  return problem;
}
