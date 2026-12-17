// Scope: the cache policy of turbo.json. Only `generate`, `typecheck` and
// `build` may be cached, because only they are deterministic and carry
// nothing secret. Every other task (the install test, the replay, live
// checks, release verification, signing, publication) must say `cache:
// false`. Every package script must be a declared task, or turbo never runs
// it and the checks never see it. A cached task must not name a credential
// variable, and the cache must stay local and quiet. Pure.
import type { Finding } from "../../lib/findings.ts";
import { isRecord } from "../../lib/record.ts";

/** The tasks whose outputs may be cached. */
export const CACHED_TASKS = ["generate", "typecheck", "build"];

/** The tasks a package script may be called, whether or not it caches. */
export const DECLARED_TASKS = [
  ...CACHED_TASKS,
  "install-test",
  "replay",
  "live-check",
  "release-verify",
  "sign",
  "publish",
];

/** Variable names that look like a credential. */
export const CREDENTIAL_NAME =
  /(token|secret|password|passwd|credential|api[_-]?key|private[_-]?key|auth|session|cookie)/i;

const where = "turbo.json";
const problem = (rule: string, text: string, fix: string): Finding => ({
  rule,
  file: where,
  problem: text,
  remedy: fix,
});

function names(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string")
    : [];
}

type Tasks = Record<string, unknown>;

const cacheable = (def: unknown): boolean =>
  isRecord(def) && def.cache !== false;

/** Every task the policy names is declared. */
function declaredProblems(tasks: Tasks): Finding[] {
  return DECLARED_TASKS.filter((task) => !isRecord(tasks[task])).map((task) =>
    problem(
      "cache-task-missing",
      `task ${task} is not declared`,
      `declare ${task} in tasks`,
    ),
  );
}

/** A task outside the cached set that can be cached. */
function neverCachedProblems(tasks: Tasks): Finding[] {
  return Object.entries(tasks)
    .filter(([name, def]) => cacheable(def) && !CACHED_TASKS.includes(name))
    .map(([name]) =>
      problem(
        "cache-never-cached",
        `task ${name} is cacheable; only ${CACHED_TASKS.join(", ")} may be`,
        `set "cache": false on ${name}`,
      ),
    );
}

const credentialProblem = (where: string, variable: string): Finding =>
  problem(
    "cache-credential",
    `${where} names ${variable}, which looks like a credential`,
    "remove it: a credential must never reach a cached task or its key",
  );

/** Credential-like variables a cached task, or the global lists every cached task reads, name. */
function credentialProblems(
  turbo: Record<string, unknown>,
  tasks: Tasks,
): Finding[] {
  const found: Finding[] = [];
  for (const [name, def] of Object.entries(tasks)) {
    if (!cacheable(def) || !isRecord(def)) continue;
    for (const variable of [...names(def.env), ...names(def.passThroughEnv)])
      if (CREDENTIAL_NAME.test(variable))
        found.push(credentialProblem(`cached task ${name}`, variable));
  }
  if (Object.values(tasks).some(cacheable))
    for (const variable of [
      ...names(turbo.globalEnv),
      ...names(turbo.globalPassThroughEnv),
    ])
      if (CREDENTIAL_NAME.test(variable))
        found.push(credentialProblem("the global environment", variable));
  return found;
}

/** A package script that turbo.json does not declare as a task. */
function scriptProblems(
  tasks: Tasks,
  packageScripts: Record<string, string[]>,
): Finding[] {
  return Object.entries(packageScripts).flatMap(([pkg, scripts]) =>
    scripts
      .filter((script) => !isRecord(tasks[script]))
      .map((script) =>
        problem(
          "cache-script-undeclared",
          `${pkg} defines the script ${script}, which turbo.json does not declare as a task`,
          `declare ${script} in turbo.json (cache: false unless it is generate, typecheck or build) or rename the script`,
        ),
      ),
  );
}

/** The cache stays local, daemon-free and inside node_modules/.cache. */
function settingProblems(turbo: Record<string, unknown>): Finding[] {
  const found: Finding[] = [];
  const remote = turbo.remoteCache;
  if (!isRecord(remote) || remote.enabled !== false)
    found.push(
      problem(
        "cache-remote",
        "the remote cache is not switched off",
        'set "remoteCache": { "enabled": false }',
      ),
    );
  if (turbo.daemon === true)
    found.push(
      problem(
        "cache-daemon",
        "the turbo daemon is switched on",
        "remove the `daemon` setting; `turbo run` uses none",
      ),
    );
  const dir = turbo.cacheDir;
  if (typeof dir !== "string" || !dir.startsWith("node_modules/.cache/"))
    found.push(
      problem(
        "cache-dir",
        "the cache directory is not an explicit directory under node_modules/.cache",
        'set "cacheDir": "node_modules/.cache/turbo" so a worktree never shares the main checkout\'s cache',
      ),
    );
  return found;
}

/** What is wrong with the turbo configuration and the packages' scripts. */
export function cachePolicyProblems(
  turbo: unknown,
  packageScripts: Record<string, string[]>,
): Finding[] {
  if (!isRecord(turbo))
    return [
      problem("cache-policy", "turbo.json is not an object", "restore it"),
    ];
  const tasks: Tasks = isRecord(turbo.tasks) ? turbo.tasks : {};
  return [
    ...declaredProblems(tasks),
    ...neverCachedProblems(tasks),
    ...credentialProblems(turbo, tasks),
    ...scriptProblems(tasks, packageScripts),
    ...settingProblems(turbo),
  ];
}
