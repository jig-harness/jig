import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * A git command that runs the repository's hooks (a commit, a merge that
 * completes, a continued rebase, a cherry-pick or revert, a push) runs for
 * as long as those hooks do, which Jig does not know. Through the command
 * wrapper with its 120-second default it is killed mid-hook in a repository
 * whose hooks are slow, so every such command a procedure prescribes passes
 * its own `--timeout-seconds`.
 */

const PLUGIN = join(import.meta.dir, "..", "..");
/** The skill-directory variable as a `SKILL.md` writes it. */
const SKILL_DIR = "$" + "{CLAUDE_SKILL_DIR}";

/** Where a command's own arguments end on a line of prose or shell. */
const ENDS = new Set(["`", ";", "|", "&", ")"]);
/** Wrapper options and how many words each takes (`command.ts`'s usage). */
const WRAPPER_ARITY = new Map([
  ["--env", 2],
  ["--stdin-file", 1],
  ["--input", 1],
  ["--stdout-file", 1],
  ["--output", 1],
  ["--stdout-exit-code", 1],
  ["--cwd", 1],
  ["--timeout-seconds", 1],
  ["--unset-prefix", 1],
]);
/** Git's global options that take their value as the next word. */
const GIT_VALUE_OPTIONS = new Set([
  "-c",
  "-C",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
]);
/**
 * Git subcommands that read or write objects and refs without touching the
 * index or the work tree, so no hook runs. Any other subcommand is taken to
 * run one (the index writes invoke `post-index-change`, checkouts
 * `post-checkout`), which keeps a subcommand nobody listed on the safe side.
 */
const HOOK_FREE_SUBCOMMANDS = new Set([
  "log",
  "show",
  "status",
  "diff",
  "rev-parse",
  "rev-list",
  "merge-base",
  "merge-tree",
  "commit-tree",
  "ls-files",
  "ls-tree",
  "cat-file",
  "show-ref",
  "for-each-ref",
  "config",
  "clean",
  "describe",
  "blame",
  "grep",
  "var",
  "hash-object",
  "check-ignore",
  "diff-tree",
  "diff-index",
  "name-rev",
  "shortlog",
  "version",
]);

/**
 * Subcommands that run no hook only in some forms: a listing or a query reads,
 * while a creation, a fetch or a ref update runs `reference-transaction` (and a
 * new worktree `post-checkout`). Each predicate takes the words after the
 * subcommand and says whether the form reads only.
 */
const READ_ONLY_FORMS = new Map<string, (rest: string[]) => boolean>([
  [
    "branch",
    (rest) =>
      rest.length > 0 &&
      rest.every((w) =>
        /^(?:--show-current|--list|-l|-a|-r|-v{1,2}|--all|--remotes|--contains|--no-contains|--merged|--no-merged|--points-at|--format=.*)$/.test(
          w,
        ),
      ),
  ],
  [
    "remote",
    (rest) => {
      // `-v` before the operation only widens a listing; `remote -v add -f`
      // still fetches.
      const operation = rest.filter((w) => w !== "-v" && w !== "--verbose");
      return (
        operation.length === 0 ||
        ["get-url", "show"].includes(operation[0] ?? "")
      );
    },
  ],
  [
    "symbolic-ref",
    (rest) =>
      !rest.some((w) => w === "-d" || w === "--delete") &&
      rest.filter((w) => !w.startsWith("-")).length === 1,
  ],
  ["worktree", (rest) => rest[0] === "list"],
]);

/** Whether a word names git's executable, by path or as `git.exe`. */
function isGit(word: string | undefined): boolean {
  return /(?:^|[\\/])git(?:\.exe)?$/i.test(word ?? "");
}

/** The words of a command from `start`, quotes removed, up to where it ends. */
function words(text: string, start: number): string[] {
  const out: string[] = [];
  let word = "";
  let inWord = false;
  let quote = "";
  for (let i = start; i < text.length; i++) {
    const c = text.charAt(i);
    if (c === "\\" && quote !== "'" && i + 1 < text.length) {
      const next = text.charAt(i + 1);
      i++;
      if (next === "\n") continue;
      if (quote === '"' && next !== '"' && next !== "\\") word += c;
      word += next;
      inWord = true;
    } else if (quote) {
      if (c === quote) quote = "";
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      inWord = true;
    } else if (ENDS.has(c)) break;
    else if (/\s/.test(c)) {
      if (inWord) out.push(word);
      word = "";
      inWord = false;
    } else {
      word += c;
      inWord = true;
    }
  }
  if (inWord) out.push(word);
  return out;
}

/** Whether the wrapped git command runs hooks and the wrapper gave no deadline. */
function lacksDeadline(args: string[]): boolean {
  let i = 0;
  let deadline = false;
  while (args[i]?.startsWith("--") && args[i] !== "--") {
    const option = args[i++] as string;
    const arity = WRAPPER_ARITY.get(option);
    if (arity === undefined) return false;
    if (option === "--timeout-seconds" && /^\d+$/.test(args[i] ?? ""))
      deadline = true;
    i += arity;
  }
  if (args[i] === "--") i++;
  if (!isGit(args[i])) return false;
  i++;
  while (i < args.length && args[i]?.startsWith("-")) {
    const option = args[i++] as string;
    if (GIT_VALUE_OPTIONS.has(option)) i++;
  }
  const subcommand = args[i] ?? "";
  if (!subcommand || HOOK_FREE_SUBCOMMANDS.has(subcommand)) return false;
  if (READ_ONLY_FORMS.get(subcommand)?.(args.slice(i + 1))) return false;
  // A rebase's `--quit` only forgets its state directory. A merge's, a
  // cherry-pick's and a revert's also delete refs (`AUTO_MERGE`), which runs
  // `reference-transaction`, and `--abort` resets index and tree.
  if (subcommand === "rebase" && args[i + 1] === "--quit") return false;
  return !deadline;
}

/** Each wrapped, hook-running git command in a text, without its deadline. */
function undeadlinedHookCommands(text: string): string[] {
  const found: string[] = [];
  const joined = text.replace(/\\\r?\n\s*/g, " ");
  for (const match of joined.matchAll(/shared\/command\.ts["']?/g)) {
    const start = match.index + match[0].length;
    if (lacksDeadline(words(joined, start)))
      found.push(joined.slice(match.index, start + 80).split("\n")[0] ?? "");
  }
  return found;
}

function sources(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "__tests__" || entry.name === "node_modules") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...sources(path));
    else if (/\.(?:md|ts)$/.test(entry.name)) files.push(path);
  }
  return files;
}

describe("hook-running commands carry a deadline", () => {
  test("the scanner finds a wrapped commit without one", () => {
    expect(
      undeadlinedHookCommands(
        `bun "${SKILL_DIR}/../../shared/command.ts" -- git commit -F m.txt`,
      ),
    ).toHaveLength(1);
    expect(
      undeadlinedHookCommands(
        'run `bun "<skill-dir>/../../shared/command.ts" --env GIT_EDITOR true -- git rebase --continue`, which',
      ),
    ).toHaveLength(1);
    for (const line of [
      'bun "<skill-dir>/../../shared/command.ts" -- git -c merge.conflictStyle=zdiff3 merge origin/main',
      'bun "<skill-dir>/../../shared/command.ts" -- git -C sub commit -m x',
      'bun "<skill-dir>/../../shared/command.ts" -- git --no-pager pull',
      'merge with `bun "<skill-dir>/../../shared/command.ts" -- git merge main`, or `git merge --abort` it',
      'bun "x/shared/command.ts" -- git merge --abort',
      'bun "x/shared/command.ts" -- git rebase --abort',
      'bun "x/shared/command.ts" -- git rm -f -- file.txt',
      'bun "x/shared/command.ts" -- git stash push',
      'bun "x/shared/command.ts" -- git restore -- file.txt',
      'bun "x/shared/command.ts" git commit -m x',
      'bun "x/shared/command.ts" -- git --git-dir .git commit -m x',
      'bun "x/shared/command.ts" --env NOTE "--timeout-seconds 3600" -- git commit -m x',
      'bun "x/shared/command.ts" -- git commit -m "document --abort behavior"',
      'bun "x/shared/command.ts" -- git commit -m "document --quit behavior"',
      'bun "x/shared/command.ts" -- git reset --merge',
      "bun 'x/shared/command.ts' -- git commit -F m.txt",
      'bun "x/shared/command.ts" -- git merge -m "--abort" main',
      'bun "x/shared/command.ts" -- git merge -m "--quit" main',
      'bun "x/shared/command.ts" \\\n  -- git commit -F m.txt',
      'bun "x/shared/command.ts" --env NOTE "a\\" b" -- git commit -m x',
      'bun "x/shared/command.ts" -- git rebase -q --continue',
      'bun "x/shared/command.ts" -- git rebase --skip',
      'bun "x/shared/command.ts" -- git add -A',
      'bun "x/shared/command.ts" -- git worktree add ../other HEAD',
      'bun "x/shared/command.ts" -- git fetch origin',
      'bun "x/shared/command.ts" -- git branch topic',
      'bun "x/shared/command.ts" -- git branch -D topic',
      'bun "x/shared/command.ts" -- git symbolic-ref HEAD refs/heads/x',
      'bun "x/shared/command.ts" -- git remote add o url',
      'bun "x/shared/command.ts" -- /usr/bin/git commit -F m.txt',
      'bun "x/shared/command.ts" -- git.exe commit -F m.txt',
      'bun "x/shared/command.ts" -- C:/Git/bin/git.exe commit -F m.txt',
      'bun "x/shared/command.ts" -- git checkout -- file.txt',
      'bun "x/shared/command.ts" -- git remote -v add -f upstream url',
      'bun "x/shared/command.ts" -- git remote -v update',
      'bun "x/shared/command.ts" -- git merge --quit',
      'bun "x/shared/command.ts" -- git cherry-pick --quit',
    ])
      expect(undeadlinedHookCommands(line)).toHaveLength(1);
  });

  test("the scanner passes a deadline and commands that run no hook", () => {
    for (const line of [
      `bun "${SKILL_DIR}/../../shared/command.ts" --timeout-seconds 3600 -- git commit -F m.txt`,
      'bun "<skill-dir>/../../shared/command.ts" --timeout-seconds 3600 --env GIT_EDITOR true -- git rebase --continue',
      'bun "<skill-dir>/../../shared/command.ts" --timeout-seconds 3600 -- git merge --abort',
      'bun "<skill-dir>/../../shared/command.ts" -- git merge-tree --write-tree a b',
      'bun "<skill-dir>/../../shared/command.ts" -- git commit-tree x',
      'bun "<skill-dir>/../../shared/command.ts" -- git log -1',
      'bun "<skill-dir>/../../shared/command.ts" -- git clean -f -- conflict-message.txt',
      'bun "<skill-dir>/../../shared/command.ts" -- git merge-base --is-ancestor a HEAD',
      'bun "<skill-dir>/../../shared/command.ts" -- git rebase --quit',
      'bun "x/shared/command.ts" -- git branch --show-current',
      'bun "x/shared/command.ts" -- git remote get-url origin',
      'bun "x/shared/command.ts" -- git symbolic-ref --short HEAD',
      'bun "x/shared/command.ts" -- git worktree list',
      'bun "x/shared/command.ts" -- git remote -v',
      'bun "x/shared/command.ts" -- git remote -v show origin',
      'bun "x/shared/command.ts" --timeout-seconds 3600 -- git merge --quit',
      'bun "x/shared/command.ts" --timeout-seconds 600 -- git fetch origin',
      'bun "x/shared/command.ts" --timeout-seconds 600 -- /usr/bin/git commit -F m.txt',
      'bun "x/shared/command.ts" --timeout-seconds 3600 -- git reset --merge',
    ])
      expect(undeadlinedHookCommands(line)).toEqual([]);
  });

  test("every command line the plugin's documents and scripts write has one", () => {
    const offenders: string[] = [];
    for (const file of sources(PLUGIN))
      for (const call of undeadlinedHookCommands(readFileSync(file, "utf8")))
        offenders.push(`${relative(PLUGIN, file)}: ${call}`);
    expect(offenders).toEqual([]);
  });

  test("do-item bounds a push that may run the full gates by the session's deadline", () => {
    const doc = (path: string) =>
      readFileSync(join(PLUGIN, path), "utf8").replace(/\s+/g, " ");
    for (const path of [
      "skills/do-item/SKILL.md",
      "skills/do-item/references/review-and-arm.md",
      "skills/do-item/references/dispatched-passes.md",
    ])
      expect(doc(path)).toContain("pre-push hook may run the full gates");
    for (const path of [
      "skills/do-item/SKILL.md",
      "skills/do-item/references/review-and-arm.md",
    ]) {
      const text = doc(path);
      expect(text).toContain("seconds left before");
      expect(text).toContain("in place of `3600`");
      expect(text).toContain("two thirds of the deadline have passed");
    }
    // A hook run before a required validation counts as one of its two runs
    // but never satisfies it; the final push's hook runs after those
    // validations, never substitutes for one, and reserves one of the two
    // runs, so a failed first full run leaves no second run and a failed
    // final hook stops without pushing again unless its repair returns
    // through validation and the pre-PR review.
    const bound = doc("skills/do-item/references/dispatched-passes.md");
    expect(bound).toContain(
      "a hook run before it counts as one of its two runs, and the full gate command itself still runs for it when the hook has spent one",
    );
    expect(bound).toContain(
      "the final push's pre-push hook runs after those validations, is never a substitute for one, and reserves one of that validation's two runs",
    );
    expect(bound).toContain(
      "a failed first direct run leaves no second run before the final push where that hook will run the full gates",
    );
    expect(bound).toContain(
      "a fix that changes nothing committed, an unrelated failure, or a second final-hook failure stops without pushing again, pushes nothing, records failed",
    );
    expect(bound).toContain(
      "a fix that changes committed content runs the complete validation plan and every applicable `do_item.gates` approval on the repair before its commit, as the skill's commit step requires, then repeats the pre-PR review",
    );
  });

  test("do-item scopes the pre-push hook stop rule to dispatched passes", () => {
    const text = readFileSync(
      join(PLUGIN, "skills/do-item/references/review-and-arm.md"),
      "utf8",
    ).replace(/\s+/g, " ");
    // The procedure for a hook that ran and failed, which the lock-wait
    // paragraph before it does not share.
    const start = text.indexOf("When the hook ran and failed");
    const end = text.indexOf("Repository hooks are mandatory", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const procedure = text.slice(start, end);

    // The unrelated-error and related-error branches both hand the decision
    // to push again to the one retry rule.
    const branch = (from: string, to: string) => {
      const at = procedure.indexOf(from);
      expect(at).toBeGreaterThan(-1);
      return procedure.slice(at, procedure.indexOf(to, at));
    };
    for (const step of [
      branch(
        "3. **judgment** — If only unrelated errors remain",
        "4. **judgment**",
      ),
      branch("4. **judgment** — If any error is related", "5. **judgment**"),
    ])
      expect(step).toContain(
        "the retry rule below decides whether to push again.",
      );

    expect(procedure).toContain(
      "After an early hook refusal on a dispatched pass, continue with validation, fix what it finds, and push after it within the pass's validation bound",
    );
    expect(procedure).toContain(
      "An interactive session with no dispatch deadline reports the blocker. It may push again when the user asks or the failure clears, after any repair that changes committed content returns through the validation plan and pre-PR review in step 4.",
    );

    // A dispatched pass has no person to ask; an interactive session has the
    // user. Pinning every sentence that speaks of stopping or of not pushing
    // makes a stop rule added to any step fail here, scoped or not.
    const stops = procedure
      .split(/(?<=\.) /)
      .filter((sentence) =>
        /\bstop(s|ped|ping)?\b|\bwithout pushing\b|\b(not|never) push\b/i.test(
          sentence,
        ),
      );
    expect(stops).toEqual([
      "- When the final push's hook fails on a dispatched pass, a repair that changes no committed content, an unrelated failure, or a second final-hook failure stops the pass without pushing again and records `failed`.",
    ]);
  });
});
