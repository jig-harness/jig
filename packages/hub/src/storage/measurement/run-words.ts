// Scope: the words of a report that the Hub may keep for good. A host chooses
// the name of a model and of a stage freely, and a person who configures one
// can write anything there. So only words that Jig or a provider made up stay.

/** The models of the harness's own catalog, by family. A test compares the two.
 * A model stays here when it leaves the catalog. */
const MODELS = {
  claude: [
    "fable-5-2",
    "opus-5-6",
    "opus-5-5",
    "sonnet-5-6",
    "sonnet-5-5",
    "haiku-5-5",
  ],
  gpt: ["6.3-astra", "6.2-sol", "6.1-terra", "6-luna"],
  gemini: ["4-carbon", "4-neon", "4-hydrogen", "helium"],
  deepseek: ["flash", "v4.1-flash", "v4.1-flash-1214", "v4.1-flash-1017"],
  glm: ["5.4", "5.3", "5.3-flash"],
  kimi: ["k3.1-pro"],
  minimax: ["m4"],
  qwen4: ["max"],
  step: ["5"],
};
const NAMES = Object.entries(MODELS)
  .flatMap(([family, names]) => names.map((name) => `${family}-${name}`))
  .join("|")
  .replaceAll(".", "\\.");
/** Who serves it, its name, the day of its release, its level of effort, and the
 * mark of its long context. */
const MODEL = new RegExp(
  `^(?:(?:opencode-go|melious|deepseek)/)?(?:${NAMES})(?:-20\\d{6})?(?:-(?:none|minimal|low|medium|high|xhigh|max))?(?:\\[1m\\])?$`,
);

/** What a harness says when it was told no name. */
const UNNAMED = "unknown";
/** All models together that nobody listed. */
const OTHER = "other";

export const keptModel = (name: string): string =>
  name === UNNAMED || MODEL.test(name) ? name : OTHER;

/** The orders that a harness carries out, which it gives as its stage. */
const STAGES: readonly unknown[] = [
  "pickup.execute",
  "conflict.resolve",
  "review.respond",
  "ci.repair",
  "followup.execute",
  "owner.duty",
];

/** Undefined when the report named no stage. */
export const keptStage = (name: unknown): string | undefined =>
  typeof name !== "string" || name === UNNAMED
    ? undefined
    : STAGES.includes(name)
      ? name
      : OTHER;
