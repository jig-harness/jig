// Scope: which launches put their agent where it cannot outlive the service.

/** The models whose agent the harness runs in an isolation, which it cannot
 * leave for another control group. Any other model counts as not isolated. */
const ISOLATED_MODELS: readonly RegExp[] = [
  /^claude-[a-z0-9.-]{1,64}$/,
  /^(?:gpt-|o[0-9]|codex-)[a-z0-9.-]{0,64}$/,
  /^gemini-[a-z0-9.-]{1,64}$/,
  /^[a-z][a-z0-9-]{0,63}\/[A-Za-z0-9._:+-]+(?:\/[A-Za-z0-9._:+-]+)*(?:#[A-Za-z0-9._:+-]+)?$/,
];

export function isIsolated(
  { target }: { readonly target: { readonly model?: string } | object },
  extra?: ReadonlySet<string>,
): boolean {
  const model = "model" in target ? target.model : undefined;
  return (
    model !== undefined &&
    (extra?.has(model) === true ||
      ISOLATED_MODELS.some((pattern) => pattern.test(model)))
  );
}
