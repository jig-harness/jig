// Scope: hold labels derived from a repository's `.config/jig.yaml` in one
// place so the Hub's readiness and the host's pre-launch checks agree.

export const DEFAULT_HOLD_LABELS: readonly string[] = ["jig:hold", "ci:hold"];

const isMapping = (
  value: unknown,
): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const labelText = (value: unknown, longest: number): string | undefined =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= longest &&
  value.isWellFormed()
    ? value
    : undefined;

const optionalMapping = (
  parent: Readonly<Record<string, unknown>>,
  key: string,
):
  | { readonly ok: true; readonly value?: Readonly<Record<string, unknown>> }
  | { readonly ok: false } => {
  const raw = parent[key];
  if (raw === undefined) return { ok: true };
  return isMapping(raw) ? { ok: true, value: raw } : { ok: false };
};

function dispatchHoldLabels(
  root: Readonly<Record<string, unknown>>,
): readonly string[] | undefined {
  const dispatch = optionalMapping(root, "dispatch");
  if (!dispatch.ok) return undefined;
  if (!dispatch.value) return [];
  const labels = optionalMapping(dispatch.value, "labels");
  if (!labels.ok) return undefined;
  const enabled = labels.value?.enabled ?? false;
  if (typeof enabled !== "boolean") return undefined;
  const rawPrefix = labels.value?.prefix;
  const prefix = rawPrefix === undefined ? "jig:" : labelText(rawPrefix, 35);
  if (!prefix || prefix !== prefix.trim() || prefix.includes(","))
    return undefined;
  return enabled ? [`${prefix}hold`] : [];
}

function ciHoldLabel(
  root: Readonly<Record<string, unknown>>,
): string | undefined {
  const ci = optionalMapping(root, "ci");
  if (!ci.ok) return undefined;
  const raw = ci.value?.hold_label;
  const label = raw === undefined ? "ci:hold" : labelText(raw, 128);
  return label?.trim() ? label : undefined;
}

/** Hold labels configured by a parsed `.config/jig.yaml` root mapping: always
 * `jig:hold`, plus `<prefix>hold` when `dispatch.labels.enabled` is true, plus
 * `ci.hold_label` (default `ci:hold`). Returns undefined on malformed values. */
export function holdLabelsFromConfig(
  root: Readonly<Record<string, unknown>>,
): readonly string[] | undefined {
  const dispatchHold = dispatchHoldLabels(root);
  const ciHold = ciHoldLabel(root);
  if (!dispatchHold || !ciHold) return undefined;
  return [...new Set(["jig:hold", ...dispatchHold, ciHold])];
}

/** Parse hold labels from the text of `.config/jig.yaml` (or absent/empty for
 * the default list). Returns undefined when the YAML or hold config is invalid. */
export function parseHoldLabels(
  yamlText: string | null | undefined,
): readonly string[] | undefined {
  if (yamlText === null || yamlText === undefined) return DEFAULT_HOLD_LABELS;
  if (yamlText.length > 256_000) return undefined;
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(yamlText);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  if (parsed === null) return DEFAULT_HOLD_LABELS;
  if (!isMapping(parsed)) return undefined;
  return holdLabelsFromConfig(parsed);
}

/** The first label on an item that matches any hold label, if any, as the
 * item carries it. Label names compare without case, as GitHub's do. */
export function matchedHoldLabel(
  labels: readonly string[],
  holds: readonly string[] = DEFAULT_HOLD_LABELS,
): string | undefined {
  const wanted = new Set(holds.map((hold) => hold.toLowerCase()));
  return labels.find((label) => wanted.has(label.toLowerCase()));
}
