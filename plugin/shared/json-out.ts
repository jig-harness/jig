/**
 * Standard JSON stdout serialization for agent-facing scripts: compact by
 * default (`JSON.stringify(value)`) so tool outputs pay no indentation tokens,
 * with human-readable indentation behind `--pretty` or `JIG_PRETTY_JSON=1`.
 */

export function isPrettyJson(
  argv: readonly string[] = process.argv,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return argv.includes("--pretty") || env.JIG_PRETTY_JSON === "1";
}

export function formatJson(value: unknown, pretty = isPrettyJson()): string {
  return pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value);
}
