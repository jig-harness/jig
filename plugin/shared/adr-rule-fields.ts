// Shared by the ADR authoring validator and the portable M5 checker.
// Other rule lists belong to their own enforcers.
const catalogFields = [
  "version",
  "generated_from",
  "interpreter",
  "adr_summaries",
];
const patternFields = [
  "id",
  "adr",
  "name",
  "tier",
  "severity",
  "pattern",
  "follow_check",
  "exclude",
  "message",
  "fix_hint",
  "implementation",
  "detector",
];

export function catalogField(key: string) {
  return catalogFields.includes(key) || key.endsWith("_rules");
}

export function patternField(key: string) {
  return (
    patternFields.includes(key) ||
    (key.startsWith("pattern_") && key.length > "pattern_".length)
  );
}
