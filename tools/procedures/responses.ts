/**
 * Turns an untrusted check or judge answer into a frozen response, or says
 * why there is none. A frozen response holds exactly the version 1 fields of
 * the [pilot protocol](../../docs/procedure-pilot.md), for this case, citing
 * only evidence the case's manifest holds content for. Its text is the
 * canonical JSON of the validated value, with any credential shape, address
 * or account identifier in prose masked, and parsing that text again gives
 * the same text and digest.
 *
 * Nothing is repaired. A field the format does not have, a key given twice, a
 * finding without its disposition or a reference outside the case refuses the
 * whole response, and so does a secret, a control character or an invisible
 * one anywhere in it.
 * A refusal names the place and the rule and quotes none of the response,
 * which can hold whatever the check read or the model wrote.
 */
import { isRecord } from "../../lib/record.ts";
import {
  attempt,
  type Failure,
  failed,
  ok,
  type Outcome,
} from "../../plugin/shared/outcome.ts";
import { canonicalJson, sha256 } from "./canonical.ts";
import type { CaseManifest, IncompleteReason } from "./contract.ts";
import { DROPPED } from "./output.ts";
import {
  forbiddenString,
  holdsSecret,
  maskForRecord,
  type SanitizePolicy,
  sanitizeText,
  withoutCutEnd,
} from "./sanitize.ts";

/** One observation of a check, or one a judge adds. */
export interface Finding {
  id: string;
  kind: string;
  scope: string;
  cause: string;
  /** Evidence identifiers of the case's manifest. */
  evidence: string[];
  claim: string;
  recommendation: string;
}

/** What a judge decided about one finding of the check. */
export interface Disposition {
  id: string;
  decision: "confirm" | "dismiss" | "uncertain";
  evidence: string[];
  reason: string;
}

interface Frozen {
  /** The canonical JSON of the validated response. */
  text: string;
  /** SHA-256 of `text`. */
  digest: string;
  /** How many pattern hits were masked in its prose. */
  redactions: number;
}

export interface FrozenCheck extends Frozen {
  findings: Finding[];
}

export interface FrozenJudge extends Frozen {
  dispositions: Disposition[];
  additions: Finding[];
}

const MOST_BYTES = 64 * 1024;
const MOST_ITEMS = 50;
const MOST_PROSE = 2_000;
const MOST_DIAGNOSTIC = 2_000;
/** The format itself nests four levels. */
const MOST_LEVELS = 16;

/** What a short text may be, and what is said of one that is not. */
export interface TextRule {
  fits: RegExp;
  rule: string;
}

/** Before a prose word: not inside a path, dotted/hyphenated/colon identifier, or word. */
const WORD_START = "(?<![A-Za-z0-9_./\\\\:-])";
/** After a prose word: not inside a path, identifier, or dotted token like `a.b`, while allowing sentence punctuation and apostrophes. */
const WORD_END = "(?![A-Za-z0-9_/\\\\-]|[.:][A-Za-z0-9_])";

const word = (pattern: string, flags = "i"): RegExp =>
  new RegExp(`${WORD_START}(?:${pattern})${WORD_END}`, flags);

const DETERMINER =
  "the|a|an|this|that|these|those|its|their|your|my|our|one|each|every|another|other|both|either|neither|such";
const MODIFIER =
  "automated|deterministic|static|baseline|assisted|original|initial|first|prior|previous|existing|reported|added|new|further|additional|judge|check|llm|ai|language|review";
const ACTOR_OR_REPORT =
  "check|checks|checker|checkers|judge|judges|model|models|llm|llms|ai|assistant|assistants|reviewer|reviewers|report|reports|finding|findings|disposition|dispositions|arm|arms|addition|additions";
const ARM_NOUN =
  "arm|arms|check|checks|checker|checkers|report|reports|finding|findings|output|outputs|result|results|claim|claims|recommendation|recommendations|observation|observations|addition|additions|side|version|run|pass";
const ARM_VERB =
  "missed|found|reported|flagged|omitted|added|dismissed|confirmed|identified|noted|failed|skipped|caught|produced|gave|says|said|shows|showed|suggests|recommends|lacks";

/**
 * Common prose clues that tell a grader which report or arm a text came from:
 * first-person pronouns, and references to the check, the judge, the model,
 * their reports, their findings or their arms
 * ([pilot protocol](../../../docs/procedure-pilot.md) § Grade once, then compare).
 * Checked on prose outside single-token code spans and double-quoted literals
 * (excluding possessives), paths and compound identifiers so ordinary
 * repository content passes alongside the judge prompt's blinding instructions.
 */
const AUTHORSHIP: readonly RegExp[] = [
  // First-person pronouns: `I` stays uppercase and `US` (country/currency) is left alone.
  word("I", ""),
  word("[Uu]s", ""),
  word("me|my|mine|myself|we|our|ours|ourselves"),
  // Determiner with up to two modifiers before an actor, report or arm noun.
  word(
    `(?:${DETERMINER})(?:\\s+(?:${MODIFIER})){0,2}\\s+(?:${ACTOR_OR_REPORT})`,
  ),
  // Possessive references to an actor, report or arm.
  word(
    "(?:check|checker|judge|model|llm|assistant|reviewer|report|finding|baseline|assisted)['’]s",
  ),
  // Unprefixed arm/actor compounds that reveal origin without a determiner.
  word(`(?:baseline|assisted)\\s+(?:${ARM_NOUN})`),
  word("(?:automated|deterministic)\\s+(?:check|checks|checker|checkers)"),
  word(
    "(?:judge\\s+model|llm\\s+judge|ai\\s+judge|check\\s+report|judge\\s+report|check\\s+finding|judge\\s+addition)",
  ),
  word(
    `(?:the|this|its|their|our|another|other)\\s+(?:baseline|assisted)\\s+(?:${ARM_VERB})`,
  ),
];

const stripLiteral = (match: string, inner: string): string =>
  /\s/.test(inner) || /['’]s(?![A-Za-z0-9_])/i.test(inner) ? match : " ";

/** Remove single-token backtick code spans and double-quoted literals so quoted repository values do not trip prose rules, while keeping quoted prose and possessives checked. */
const stripQuoted = (text: string): string =>
  text
    .replace(/`([^`]*)`/g, stripLiteral)
    .replace(/"((?:[^"\\]|\\.)*)"/g, stripLiteral);

/** Whether prose in `text` appears to name the check, judge, model, report, arm or an author. */
const revealsAuthor = (text: string): boolean => {
  const prose = stripQuoted(text);
  return AUTHORSHIP.some((form) => form.test(prose));
};

/** A name or an identifier. A case's own names follow it too. */
export const NAME: TextRule = {
  fits: /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
  rule: "is not 1 to 64 letters, digits, dots, hyphens and underscores",
};
/** What a finding is about. A case's scope follows it too, so a finding can repeat it. */
export const SCOPE: TextRule = {
  fits: /^(?=.*\S)[^\n\t]{1,256}$/u,
  rule: "is not one line of 1 to 256 characters",
};
/** Text that only has to be one of a known set. */
const ANY: TextRule = { fits: /^/, rule: "" };

const DECISIONS = ["confirm", "dismiss", "uncertain"] as const;

const ENVELOPE = ["version", "case", "status"];
const FINDING = [
  "id",
  "kind",
  "scope",
  "cause",
  "evidence",
  "claim",
  "recommendation",
];
const DISPOSITION = ["id", "decision", "evidence", "reason"];
const FORMAT = new Set([
  ...ENVELOPE,
  ...FINDING,
  ...DISPOSITION,
  "findings",
  "dispositions",
  "additions",
]);

/** The index after the string that opens at `start`; the text's end when nothing closes it. */
function stringEnd(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === '"') return i + 1;
  }
  return text.length;
}

const KEY_TAIL = /\s*:/y;

/** The key the string from `start` to `end` is, decoded; null when it is a value, or no JSON string at all. */
function keyAt(text: string, start: number, end: number): string | null {
  KEY_TAIL.lastIndex = end;
  if (!KEY_TAIL.test(text)) return null;
  const key = attempt("no-string", "a key", () =>
    String(JSON.parse(text.slice(start, end))),
  );
  return key.ok ? key.value : null;
}

/**
 * What `JSON.parse` does not report: a key given twice in one object, whose
 * first value it drops, and nesting deep enough to trouble what walks the
 * value next. One pass over a text that need not be JSON; whether it is, the
 * parser says.
 */
function hiddenFault(text: string): string | null {
  const open: Set<string>[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if ("{[".includes(c)) open.push(new Set());
    else if ("}]".includes(c)) open.pop();
    else if (c === '"') {
      const end = stringEnd(text, i);
      const key = keyAt(text, i, end);
      if (key !== null && open.at(-1)?.has(key))
        return "gives one key twice in an object";
      if (key !== null) open.at(-1)?.add(key);
      i = end - 1;
    }
    if (open.length > MOST_LEVELS) return `nests over ${MOST_LEVELS} levels`;
  }
  return null;
}

/** A path with every name that is not the format's own left out: an unknown key is the response's text. */
const placeOnly = (path: string): string =>
  path.replace(/\.([A-Za-z_]\w*)/g, (step, name: string) =>
    FORMAT.has(name) ? step : ".<unknown key>",
  );

/** The one JSON object `text` is, free of secrets and control characters. */
function readObject(
  text: string,
  policy: SanitizePolicy,
): Outcome<Record<string, unknown>, IncompleteReason> {
  if (Buffer.byteLength(text) > MOST_BYTES)
    return failed("too-large", `$ is over ${MOST_BYTES} bytes`);
  if (holdsSecret(text, policy))
    return failed("unsafe-output", "$ holds a value that may not leave");
  const fault = hiddenFault(text);
  if (fault !== null) return failed("malformed-response", `$ ${fault}`);
  // The parser's own message quotes the text, so it goes no further than here.
  const parsed = attempt("malformed-response", "$", (): unknown =>
    JSON.parse(text),
  );
  if (!parsed.ok || !isRecord(parsed.value))
    return failed(
      "malformed-response",
      "$ is not one JSON object and nothing else",
    );
  const place = forbiddenString(parsed.value, policy);
  return place === null
    ? ok(parsed.value)
    : failed(
        "unsafe-output",
        `${placeOnly(place)} holds a secret, a control character or an invisible one`,
      );
}

/**
 * Reads a response field by field. The first rule broken is kept and the rest
 * is read on without meaning: `freeze` gives nothing once there is a failure.
 */
class Reading {
  private failure: Failure<IncompleteReason> | null = null;
  private redactions = 0;
  private readonly policy: SanitizePolicy;
  /** The evidence a response may cite: what the manifest holds content for. */
  private readonly citable: ReadonlySet<string>;

  constructor(policy: SanitizePolicy, manifest: CaseManifest) {
    this.policy = policy;
    this.citable = new Set(
      manifest.evidence
        .filter((record) => record.digest !== null)
        .map((record) => record.id),
    );
  }

  refuse(
    place: string,
    rule: string,
    code: IncompleteReason = "malformed-response",
  ): void {
    this.failure ??= { code, reason: `${place} ${rule}` };
  }

  /** An object with exactly the fields `names`. */
  fields(
    place: string,
    value: unknown,
    names: readonly string[],
  ): Record<string, unknown> {
    if (!isRecord(value)) {
      this.refuse(place, "is not an object");
      return {};
    }
    const lacking = names.find((name) => !Object.hasOwn(value, name));
    if (lacking !== undefined) this.refuse(place, `has no ${lacking}`);
    if (Object.keys(value).some((key) => !names.includes(key)))
      this.refuse(place, "has a field the format does not have");
    return value;
  }

  /** A list of at most `most` entries, each read by `read` at its own place. */
  list<T>(
    place: string,
    value: unknown,
    most: number,
    read: (place: string, item: unknown) => T,
  ): T[] {
    if (!Array.isArray(value) || value.length > most) {
      this.refuse(place, `is not a list of at most ${most} entries`);
      return [];
    }
    return value.map((item: unknown, i) => read(`${place}[${i}]`, item));
  }

  /** Text that says what a finding is about. It is compared, so it is refused rather than masked. */
  identity(place: string, value: unknown, { fits, rule }: TextRule): string {
    if (typeof value !== "string") {
      this.refuse(place, "is not text");
      return "";
    }
    if (sanitizeText(value, this.policy).masked > 0)
      this.refuse(
        place,
        "holds a credential shape, an address or an account identifier",
        "unsafe-output",
      );
    if (!fits.test(value)) this.refuse(place, rule);
    return value;
  }

  /** A claim or a recommendation: prose that names no report, its arm or its author. */
  blind(place: string, value: unknown): string {
    const text = this.prose(place, value);
    if (revealsAuthor(text))
      this.refuse(
        place,
        "names the check, its report, its findings or its author, so it may not enter a blinded packet",
        "unblinded-output",
      );
    return text;
  }

  /** Text a person reads, its pattern hits masked. */
  prose(place: string, value: unknown): string {
    if (typeof value !== "string" || value.trim() === "") {
      this.refuse(place, "is not text, or is blank");
      return "";
    }
    const tooLong = `is over ${MOST_PROSE} characters`;
    if (value.length > MOST_PROSE) {
      this.refuse(place, tooLong);
      return "";
    }
    const clean = sanitizeText(value, this.policy);
    if (clean.text.length > MOST_PROSE)
      this.refuse(place, `${tooLong} once masked`);
    this.redactions += clean.masked;
    return clean.text;
  }

  /** The evidence a finding or a disposition rests on. */
  evidence(place: string, value: unknown): string[] {
    const cited = this.list(place, value, this.citable.size, (at, item) => {
      const id = this.identity(at, item, ANY);
      if (!this.citable.has(id))
        this.refuse(at, "is no evidence this case holds");
      return id;
    });
    if (cited.length === 0) this.refuse(place, "cites no evidence");
    if (new Set(cited).size < cited.length)
      this.refuse(place, "cites one piece of evidence twice");
    return cited;
  }

  finding(place: string, value: unknown): Finding {
    const field = this.fields(place, value, FINDING);
    const name = (key: string) =>
      this.identity(`${place}.${key}`, field[key], NAME);
    return {
      id: name("id"),
      kind: name("kind"),
      scope: this.identity(`${place}.scope`, field.scope, SCOPE),
      cause: name("cause"),
      evidence: this.evidence(`${place}.evidence`, field.evidence),
      claim: this.blind(`${place}.claim`, field.claim),
      recommendation: this.blind(
        `${place}.recommendation`,
        field.recommendation,
      ),
    };
  }

  /** Findings under names that are neither each other's nor in `taken`. */
  findings(
    place: string,
    value: unknown,
    taken: readonly string[] = [],
  ): Finding[] {
    const findings = this.list(place, value, MOST_ITEMS, (at, item) =>
      this.finding(at, item),
    );
    const seen = new Set(taken);
    for (const [i, { id }] of findings.entries()) {
      if (seen.has(id))
        this.refuse(`${place}[${i}].id`, "already names another finding");
      seen.add(id);
    }
    return findings;
  }

  disposition(place: string, value: unknown): Disposition {
    const field = this.fields(place, value, DISPOSITION);
    const decision = DECISIONS.find((known) => known === field.decision);
    if (decision === undefined)
      this.refuse(`${place}.decision`, `is none of ${DECISIONS.join(", ")}`);
    return {
      id: this.identity(`${place}.id`, field.id, NAME),
      decision: decision ?? "uncertain",
      evidence: this.evidence(`${place}.evidence`, field.evidence),
      reason: this.prose(`${place}.reason`, field.reason),
    };
  }

  /** One disposition for each of the check's findings, and no other. */
  dispositions(value: unknown, asked: readonly string[]): Disposition[] {
    const place = "$.dispositions";
    const dispositions = this.list(place, value, MOST_ITEMS, (at, item) =>
      this.disposition(at, item),
    );
    const left = new Set(asked);
    for (const [i, { id }] of dispositions.entries())
      if (!left.delete(id))
        this.refuse(
          `${place}[${i}].id`,
          "names no finding of the check that is still undecided",
        );
    if (left.size > 0)
      this.refuse(place, `leaves ${left.size} of the check's findings out`);
    return dispositions;
  }

  /** The response as it is kept, or the first rule it broke. */
  freeze(value: Record<string, unknown>): Outcome<Frozen, IncompleteReason> {
    if (this.failure !== null)
      return failed(this.failure.code, this.failure.reason);
    const text = canonicalJson(value);
    if (Buffer.byteLength(text) > MOST_BYTES)
      return failed("too-large", `$ is over ${MOST_BYTES} bytes once masked`);
    return ok({ text, digest: sha256(text), redactions: this.redactions });
  }
}

/** The envelope both answers share. */
interface Opened {
  reading: Reading;
  fields: Record<string, unknown>;
  /** The envelope's own fields, as the frozen response repeats them. */
  envelope: { version: 1; case: string; status: "complete" };
}

/** Read the envelope of an answer about `manifest`'s case; `unfinished` is what one that declares itself incomplete is. */
function openResponse(
  text: string,
  manifest: CaseManifest,
  policy: SanitizePolicy,
  lists: readonly string[],
  unfinished: IncompleteReason,
): Outcome<Opened, IncompleteReason> {
  const read = readObject(text, policy);
  if (!read.ok) return read;
  const reading = new Reading(policy, manifest);
  const fields = reading.fields("$", read.value, [...ENVELOPE, ...lists]);
  if (fields.version !== 1) reading.refuse("$.version", "is not 1");
  if (fields.case !== manifest.case)
    reading.refuse("$.case", "is not the case that was asked about");
  if (fields.status === "incomplete")
    reading.refuse("$.status", "says the answer is incomplete", unfinished);
  if (fields.status !== "complete")
    reading.refuse("$.status", "is not complete");
  const envelope = {
    version: 1,
    case: manifest.case,
    status: "complete",
  } as const;
  return ok({ reading, fields, envelope });
}

/** Validate, sanitize and freeze a check's answer about `manifest`'s case. */
export function parseCheckResponse(
  text: string,
  manifest: CaseManifest,
  policy: SanitizePolicy,
): Outcome<FrozenCheck, IncompleteReason> {
  const opened = openResponse(
    text,
    manifest,
    policy,
    ["findings"],
    "check-failed",
  );
  if (!opened.ok) return opened;
  const { reading, fields, envelope } = opened.value;
  const findings = reading.findings("$.findings", fields.findings);
  const frozen = reading.freeze({ ...envelope, findings });
  return frozen.ok ? ok({ ...frozen.value, findings }) : frozen;
}

/** Validate, sanitize and freeze a judge's answer to `check`, which a refusal leaves as it was. */
export function parseJudgeResponse(
  text: string,
  manifest: CaseManifest,
  check: FrozenCheck,
  policy: SanitizePolicy,
): Outcome<FrozenJudge, IncompleteReason> {
  const opened = openResponse(
    text,
    manifest,
    policy,
    ["dispositions", "additions"],
    "malformed-response",
  );
  if (!opened.ok) return opened;
  const { reading, fields, envelope } = opened.value;
  const asked = check.findings.map((finding) => finding.id);
  const dispositions = reading.dispositions(fields.dispositions, asked);
  const additions = reading.findings("$.additions", fields.additions, asked);
  const frozen = reading.freeze({ ...envelope, dispositions, additions });
  return frozen.ok ? ok({ ...frozen.value, dispositions, additions }) : frozen;
}

const CUT = "(cut) ";

/** `text` masked, without the end that its bound may have cut a secret at. */
function maskWhole(text: string, policy: SanitizePolicy): string {
  if (!text.endsWith(DROPPED)) return maskForRecord(text, policy);
  const printed = maskForRecord(text.slice(0, -DROPPED.length), policy);
  return withoutCutEnd(printed, policy) + DROPPED;
}

/**
 * A program's error output or a failure's text, fit for a local record:
 * secrets and pattern hits masked, control characters removed, and only the
 * end of a long one kept, which is where a failing program says why. It is
 * masked before it is cut, so the cut leaves no part of a secret. Error
 * output that was already cut at its bound, which its last line says, can end
 * inside a secret that no longer matches, so it loses its end as well.
 */
export function sanitizeDiagnostic(
  text: string,
  policy: SanitizePolicy,
): string {
  const clear = maskWhole(text, policy).trim();
  if (clear.length <= MOST_DIAGNOSTIC) return clear;
  const end = clear.slice(CUT.length - MOST_DIAGNOSTIC);
  // The cut can fall between the halves of one character.
  return CUT + end.replace(/^\p{Cs}/u, "");
}
