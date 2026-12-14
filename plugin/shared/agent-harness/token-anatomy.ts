/**
 * What a model request's tokens were, split by what each bills as: the
 * [token anatomy](../../../GLOSSARY.md). `HarnessUsage` (`port.ts`) keeps a
 * pass's input as one count, which prices conservatively; the anatomy keeps
 * uncached input, input written to the prompt cache, input read back from
 * it, output and reasoning apart, so a cache's effect and a reasoning
 * model's share can be seen.
 *
 * `output` here never includes `reasoning`: a program that counts reasoning
 * inside its output (Codex, Claude Code's thinking) has it taken out, so
 * the fields together are every token the request billed.
 *
 * A model's name comes from a transcript or an export, which is text another
 * program wrote, so it reaches a report only when it has the shape of a model
 * identifier, names a known model family and does not have the shape of a
 * credential (`modelLabel`); anything else is counted under `unrecognised`.
 * The check reads the name's form: it cannot prove a vendor issued it.
 */

/** One request's tokens, or a sum of requests', by what they bill as. */
export interface TokenAnatomy {
  /** Input the request sent that no cache served or stored. */
  uncached: number;
  /** Input written to the prompt cache. */
  cacheWrite: number;
  /** Input read back from the prompt cache. */
  cacheRead: number;
  /** Output, reasoning left out. */
  output: number;
  /** Reasoning (thinking) tokens. */
  reasoning: number;
}

/** The label of a request whose model the transcript did not name. */
const UNKNOWN_MODEL = "unknown";
/** The label of a model name that does not have a model identifier's shape. */
const UNRECOGNISED_MODEL = "unrecognised";

/** A model identifier as a vendor writes one: letters, digits and `._:/+-`, starting with a letter or digit, with a provider's `@<date>` version where it writes one. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,95}(@\d{8})?$/;

/**
 * The shapes of credentials a model identifier must not have: a secret key
 * with a vendor's prefix (`sk-…`, `ghp_…`, `xoxb-…`, `glpat-…`, `AIza…`), a
 * cloud access key id (`AKIA…`), and one unbroken run of 32 or more letters
 * and digits, which no model name is.
 */
const KEY_SHAPES: readonly RegExp[] = [
  /^(sk|rk|pk)[-_]/i,
  /^(ghp|gho|ghu|ghs|ghr|github_pat|glpat|xox[abpors])[-_]/i,
  /^AIza[0-9A-Za-z_-]{20,}$/,
  /^(AKIA|ASIA|AGPA|AIDA|AROA|ANPA|ANVA|AIPA)[A-Z0-9]{12,}$/,
  /[A-Za-z0-9]{32,}/,
];

/** The families a vendor's model names start with. */
const FAMILY =
  /^(claude|gpt|o[0-9]|codex|chatgpt|gemini|gemma|glm|kimi|qwen|deepseek|minimax|mimo|llama|mistral|mixtral|codestral|devstral|magistral|grok|nemotron|command)(?![A-Za-z])/i;

/** What may stand before a model's own name: a provider's path segment, or a cloud's region and vendor. */
const PROVIDER_PREFIX =
  /^((anthropic|openai|google|opencode|opencode-go|openrouter|melious|zai|z-ai|zhipuai|moonshotai|deepseek|qwen|minimax|meta-llama|mistralai|x-ai|xai|vertex|bedrock|amazon-bedrock|azure)[/:]|((us|eu|apac|global)\.)?anthropic\.)*/i;

/** Whether `text` has the shape of a credential rather than a name. */
export function keyShaped(text: string): boolean {
  return KEY_SHAPES.some((shape) => shape.test(text));
}

/** The anatomy of nothing. */
export function zeroAnatomy(): TokenAnatomy {
  return { uncached: 0, cacheWrite: 0, cacheRead: 0, output: 0, reasoning: 0 };
}

/** `into` with `add` added to it, in place; returns `into`. */
export function addAnatomy(
  into: TokenAnatomy,
  add: TokenAnatomy,
): TokenAnatomy {
  into.uncached += add.uncached;
  into.cacheWrite += add.cacheWrite;
  into.cacheRead += add.cacheRead;
  into.output += add.output;
  into.reasoning += add.reasoning;
  return into;
}

/** Every token the anatomy holds. */
export function anatomyTotal(a: TokenAnatomy): number {
  return a.uncached + a.cacheWrite + a.cacheRead + a.output + a.reasoning;
}

/** The input tokens, cached or not. */
export function anatomyInput(a: TokenAnatomy): number {
  return a.uncached + a.cacheWrite + a.cacheRead;
}

/** The share of input read from the cache, in percent; `null` with no input. */
export function cacheHitPercent(a: TokenAnatomy): number | null {
  const input = anatomyInput(a);
  return input === 0 ? null : (100 * a.cacheRead) / input;
}

/** Whether a field that is present is not a count: absent and `null` are no fault. */
export function badCount(value: unknown): boolean {
  return (
    value !== undefined &&
    value !== null &&
    !(typeof value === "number" && Number.isFinite(value) && value >= 0)
  );
}

/** A count a transcript holds: a finite number at least 0, else 0. */
export function tokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : 0;
}

/** Whether `model` is an identifier of a known family, and not shaped like a credential. */
function knownModel(model: string): boolean {
  return (
    MODEL_ID.test(model) &&
    !keyShaped(model) &&
    FAMILY.test(model.replace(PROVIDER_PREFIX, ""))
  );
}

/** Whether `text` is a label `modelLabel` gives. */
export function isModelLabel(text: string): boolean {
  return (
    text === UNKNOWN_MODEL || text === UNRECOGNISED_MODEL || knownModel(text)
  );
}

/**
 * The label a model is reported under: its identifier when it has a model
 * identifier of a known family, `unknown` when none was named,
 * `unrecognised` for any other text.
 */
export function modelLabel(model: unknown): string {
  if (model === null || model === undefined || model === "")
    return UNKNOWN_MODEL;
  return typeof model === "string" && knownModel(model)
    ? model
    : UNRECOGNISED_MODEL;
}

/** Add `anatomy` to `model`'s entry of `byModel`, creating it. */
export function addToModel(
  byModel: Map<string, TokenAnatomy>,
  model: string,
  anatomy: TokenAnatomy,
): void {
  const entry = byModel.get(model) ?? zeroAnatomy();
  byModel.set(model, addAnatomy(entry, anatomy));
}
