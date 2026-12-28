// Scope: which CI provider a forge check belongs to, as the Hub's check
// observations name it.

/** The CI provider that a check run's app stands for: the same names that
 * `checkRun` in intake/github-facts.ts gives its observations. */
const CHECK_PROVIDERS = {
  "github-actions": "github-actions",
  buildkite: "buildkite",
  "circleci-checks": "circleci",
} as const;

/** The provider of a check with this app. A check of any other app, and a
 * commit status, is a custom one. */
export function checkProvider(app: string | null): string {
  return app !== null && Object.hasOwn(CHECK_PROVIDERS, app)
    ? CHECK_PROVIDERS[app as keyof typeof CHECK_PROVIDERS]
    : "custom";
}
