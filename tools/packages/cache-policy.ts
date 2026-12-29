// Scope: the cache policy of packages/turbo.json. Only `generate`, `typecheck` and
// `build` may be cached, because only they are deterministic and carry
// nothing secret. Every other task (the install test, the replay, live
// checks, release verification, signing, publication) must say `cache:
// false`. Every package script must be a declared task, or turbo never runs
// it and the checks never see it. A cached task must not name a credential
// variable, and the cache must stay local and quiet. Environment variables
// that reach a cached task or its key come from an allow-list, the key holds
// the named parts (lockfile, tool versions, shared configuration, the build
// scripts, the platform), and no package may carry a Turborepo configuration
// of its own that could loosen the root's. Pure.
import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { Finding } from "../../lib/findings.ts";
import { isRecord } from "../../lib/record.ts";
import { swallow } from "../../plugin/shared/errors.ts";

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

/** The only variables a cached task or the cache key may read. */
export const ALLOWED_ENV = ["JIG_PACKAGES_PLATFORM"];

/** What the cache key must hold: files whose change alters a cached result. */
export const REQUIRED_GLOBAL_DEPENDENCIES = [
  "bun.lock",
  "bunfig.toml",
  "mise.toml",
  "package.json",
  "packages/turbo.json",
  "packages/tsconfig.base.json",
  "tools/packages/task.ts",
  "tools/packages/build-package.ts",
  "tools/packages/evidence.ts",
  "tools/packages/boundaries.ts",
  "tools/packages/inputs.ts",
  "tools/packages/exit-status.ts",
  "tools/packages/artifact-check.ts",
  "tools/packages/artifact-tree.ts",
  "tools/packages/artifact-workers.ts",
  "tools/packages/child.ts",
  "lib/cli.ts",
  "lib/files.ts",
  "lib/markdown-code.ts",
  "lib/markdown-marks.ts",
  "lib/vendor/micromark.mjs",
  "lib/record.ts",
  "lib/tree-root.ts",
  "lib/bounded-shell.ts",
  "plugin/shared/guards.ts",
  "plugin/shared/outcome.ts",
  "plugin/shared/yaml.ts",
  "plugin/shared/vendor/js-yaml.mjs",
];

/** What `build` and `typecheck` run after: the generated files they read. */
const REQUIRED_DEPENDS_ON = ["generate", "^generate"];

const where = "packages/turbo.json";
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

/** Every task the policy names is declared, and no package-specific override loosens it. */
function declaredProblems(tasks: Tasks): Finding[] {
  const missing = DECLARED_TASKS.filter((task) => !isRecord(tasks[task])).map(
    (task) =>
      problem(
        "cache-task-missing",
        `task ${task} is not declared`,
        `declare ${task} in tasks`,
      ),
  );
  const overrides = Object.keys(tasks)
    .filter((name) => name.includes("#"))
    .map((name) =>
      problem(
        "cache-task-override",
        `task ${name} is a package-specific override, which can replace the definition this policy validated`,
        "remove it and use the root task definition; no package overrides a task",
      ),
    );
  return [...missing, ...overrides];
}

/** A task outside the cached set that can be cached. */
function neverCachedProblems(tasks: Tasks): Finding[] {
  return Object.entries(tasks)
    .filter(
      ([name, def]) =>
        !name.includes("#") && cacheable(def) && !CACHED_TASKS.includes(name),
    )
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

/** Environment variables outside the allow-list on a cached task, or in the key. */
function envProblems(turbo: Record<string, unknown>, tasks: Tasks): Finding[] {
  const found: Finding[] = [];
  const check = (owner: string, list: string[], allowed: string[]) => {
    for (const variable of list)
      if (!allowed.includes(variable) && !CREDENTIAL_NAME.test(variable))
        found.push(
          problem(
            "cache-env-not-allowed",
            `${owner} names ${variable}, which is not on the allow-list (${allowed.join(", ") || "none"})`,
            "remove it, or add it to ALLOWED_ENV in tools/packages/cache-policy.ts in a reviewed change; wildcards are never allowed",
          ),
        );
  };
  for (const [name, def] of Object.entries(tasks)) {
    if (!cacheable(def) || !isRecord(def)) continue;
    check(`cached task ${name} env`, names(def.env), ALLOWED_ENV);
    check(`cached task ${name} passThroughEnv`, names(def.passThroughEnv), []);
  }
  check("globalEnv", names(turbo.globalEnv), ALLOWED_ENV);
  check("globalPassThroughEnv", names(turbo.globalPassThroughEnv), []);
  return found;
}

/** The parts the key must hold, and the order build and typecheck keep. */
function keyProblems(turbo: Record<string, unknown>, tasks: Tasks): Finding[] {
  const deps = names(turbo.globalDependencies);
  const found = REQUIRED_GLOBAL_DEPENDENCIES.filter(
    (f) => !deps.includes(f),
  ).map((f) =>
    problem(
      "cache-key-missing",
      `globalDependencies does not hold ${f}, so a change to it would reuse a stale result`,
      `add ${f} to globalDependencies`,
    ),
  );
  for (const [name, def] of Object.entries(tasks)) {
    if (!cacheable(def) || !isRecord(def)) continue;
    if (def.inputs !== undefined)
      found.push(
        problem(
          "cache-inputs-override",
          `cached task ${name} overrides inputs, which can leave files needed to invalidate the cache out of the key`,
          `remove inputs from ${name}; a cached task reads its package's files and the global dependencies`,
        ),
      );
  }
  for (const variable of ALLOWED_ENV)
    if (!names(turbo.globalEnv).includes(variable))
      found.push(
        problem(
          "cache-key-missing",
          `globalEnv does not hold ${variable}, so the platform is not in the cache key`,
          `add ${variable} to globalEnv`,
        ),
      );
  for (const task of ["build", "typecheck"]) {
    const def = tasks[task];
    const after = isRecord(def) ? names(def.dependsOn) : [];
    for (const need of REQUIRED_DEPENDS_ON.filter((d) => !after.includes(d)))
      found.push(
        problem(
          "cache-key-missing",
          `${task} does not depend on ${need}, so it can read a generated file that is not up to date`,
          `add ${need} to ${task}.dependsOn`,
        ),
      );
  }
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

/** Whether `dir` is a normalized relative directory strictly under node_modules/.cache. */
export function isCacheDir(dir: unknown): boolean {
  if (typeof dir !== "string" || dir.includes("\\")) return false;
  const parts = dir.split("/");
  if (parts.includes("") || parts.includes(".") || parts.includes(".."))
    return false;
  return (
    parts.length >= 3 && parts[0] === "node_modules" && parts[1] === ".cache"
  );
}

/** The cache stays local, daemon-free and inside node_modules/.cache. */
function settingProblems(turbo: Record<string, unknown>): Finding[] {
  const found: Finding[] = [];
  if (turbo.envMode !== "strict")
    found.push(
      problem(
        "cache-env-mode",
        'envMode is not "strict", so a task sees variables the key does not hold',
        'set "envMode": "strict"',
      ),
    );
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
  if (!isCacheDir(dir))
    found.push(
      problem(
        "cache-dir",
        "the cache directory is not a normalized explicit directory under node_modules/.cache",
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
    ...envProblems(turbo, tasks),
    ...keyProblems(turbo, tasks),
    ...scriptProblems(tasks, packageScripts),
    ...settingProblems(turbo),
  ];
}

/**
 * A package's declared bundled sources must exist, lie outside `packages/`
 * and be held by a `globalDependencies` glob (`<dir>/**`), or a change to
 * them would reuse a stale result.
 */
export function bundledSourceProblems(
  turbo: unknown,
  packages: { name: string; bundledSources?: string[] }[],
  exists: (path: string) => boolean,
): Finding[] {
  const held = isRecord(turbo) ? names(turbo.globalDependencies) : [];
  return packages.flatMap((pkg) =>
    (pkg.bundledSources ?? []).flatMap((dir) => [
      ...(dir === "packages" || dir.startsWith("packages/")
        ? [
            problem(
              "bundled-source-in-packages",
              `${pkg.name} bundles ${dir}, which is inside packages/; a package reads another through a workspace dependency`,
              "declare a workspace dependency, or move the shared code out of packages/",
            ),
          ]
        : []),
      ...(exists(dir)
        ? []
        : [
            problem(
              "bundled-source-missing",
              `${pkg.name} declares the bundled source ${dir}, which does not exist`,
              "remove it from bundledSources or restore the folder",
            ),
          ]),
      ...(held.includes(`${dir}/**`)
        ? []
        : [
            problem(
              "cache-key-missing",
              `globalDependencies does not hold ${dir}/**, which ${pkg.name} bundles, so a change to it would reuse a stale result`,
              `add ${dir}/** to globalDependencies`,
            ),
          ]),
    ]),
  );
}

/** A package that carries a Turborepo configuration of its own. */
export function packageTurboProblems(
  dirs: string[],
  exists: (path: string) => boolean,
): Finding[] {
  return dirs.flatMap((dir) =>
    ["turbo.json", "turbo.jsonc"]
      .filter((file) => exists(`${dir}/${file}`))
      .map((file) => ({
        rule: "cache-package-turbo",
        file: `${dir}/${file}`,
        problem: `${dir} has its own Turborepo configuration, which can make a never-cached task cacheable; the policy reads only ${where}`,
        remedy: `delete ${dir}/${file} and declare the task in ${where}`,
      })),
  );
}

/** The root `workspaces` must be exactly `["packages/*"]`: no other package takes part in the key. */
export function rootWorkspaceProblems(rootPackage: unknown): Finding[] {
  const workspaces = isRecord(rootPackage) ? rootPackage.workspaces : undefined;
  const ok =
    Array.isArray(workspaces) &&
    workspaces.length === 1 &&
    workspaces[0] === "packages/*";
  return ok
    ? []
    : [
        {
          rule: "workspaces-root",
          file: "package.json",
          problem: `the root workspaces are ${JSON.stringify(workspaces)}, not ["packages/*"]`,
          remedy:
            'set "workspaces": ["packages/*"]; a package elsewhere is outside the selection and the cache key',
        },
      ];
}

/** Whether `path` is a directory under `base` with no symbolic link on the way to it. */
export function isRealDirectory(base: string, path: string): boolean {
  let at = base;
  for (const segment of path.split("/")) {
    at = join(at, segment);
    try {
      const stat = lstatSync(at);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    } catch (error) {
      swallow(error, `${at} could not be read, so it is not a real directory`);
      return false;
    }
  }
  return true;
}
