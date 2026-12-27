import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load } from "../../../../plugin/shared/yaml.ts";
import {
  checkConfig,
  loadSchema,
} from "../../../../packages/harness/src/skills/audit/lib/schema.ts";
import {
  cleanupRepos,
  fit,
  fitIn,
  ids,
  type Report,
  repo,
} from "./config-fit-harness.ts";
import {
  cleanEnv,
  commit,
  fakeGh,
  git,
  runScript,
  withOrigin,
  withPath,
} from "./helpers.ts";

afterAll(cleanupRepos);

describe.skipIf(process.platform === "win32")("the forge", () => {
  const pulls = (checks: string[], logins: string[]) =>
    JSON.stringify(
      [1, 2, 3].map((n) => ({
        number: n,
        title: `feat: change ${n} (ENG-${n})`,
        headRefName: `eng-${n}-change`,
        baseRefName: "main",
        statusCheckRollup: checks.map((name) => ({ name })),
        reviews: logins.map((login) => ({ author: { login } })),
        comments: [],
      })),
    );
  const answers = (over: Record<string, string> = {}) => ({
    "repo view": JSON.stringify({
      nameWithOwner: "example/web",
      defaultBranchRef: { name: "main" },
      deleteBranchOnMerge: false,
    }),
    "branches/main/protection": JSON.stringify({
      required_status_checks: { contexts: ["build"], checks: [] },
      required_pull_request_reviews: { required_approving_review_count: 1 },
    }),
    "rules/branches/main": JSON.stringify([
      {
        type: "required_status_checks",
        parameters: { required_status_checks: [{ context: "lint" }] },
      },
    ]),
    "--state merged": pulls(["build"], ["example-review", "a-person"]),
    "--state open": JSON.stringify([
      { number: 7, baseRefName: "main", headRefName: "eng-7-change" },
      { number: 8, baseRefName: "eng-7-change", headRefName: "eng-8-more" },
      // Into a release branch, which no open pull request is: not stacked.
      { number: 9, baseRefName: "release-1.x", headRefName: "backport-fix" },
    ]),
    "label list": JSON.stringify([{ name: "agent-authored" }]),
    "users/example-review[bot]": JSON.stringify({ type: "Bot" }),
    ...over,
  });

  function online(
    config: string,
    over?: Record<string, string>,
    files: Record<string, string> = {},
  ) {
    return onlineIn(repo({ ".config/jig.yaml": config, ...files }), over);
  }

  /** config-fit against the fake forge, in an existing repository. */
  function onlineIn(dir: string, over?: Record<string, string>) {
    const bin = fakeGh(dir, answers(over));
    return fitIn(dir, [], cleanEnv({ PATH: withPath(bin) }));
  }

  test("required checks that never ran, stacking, labels, reviewers and issue keys", () => {
    const report = online(`repository:
  base_branch: main
review:
  bots: ["ghost-review[bot]"]
pull_requests:
  stacking: none
  labels: [agent-authored, missing-label]
`);
    expect(report.forge).toBe("checked");
    expect(report.facts.branch_protection).toBe("requires build, lint");
    expect(report.facts.required_reviews).toBe("1");
    expect(report.facts.stacked_open_pulls).toBe("1");
    const all = ids(report);
    expect(all).toContain("derivation:required-check:lint");
    expect(all).not.toContain("derivation:required-check:build");
    expect(all).toContain("contradiction:pull_requests.stacking");
    expect(all).toContain("derivation:pull_requests.labels:missing-label");
    expect(all).not.toContain("derivation:pull_requests.labels:agent-authored");
    expect(all).toContain("contradiction:review.bots:ghost-review[bot]");
    expect(all).toContain("suggestion:issue_tracker.team");
  });

  test("a full page of open pull requests leaves a base it does not contain unchecked, not unstacked", () => {
    const page = Array.from({ length: 200 }, (_, i) => ({
      number: 100 + i,
      baseRefName: "main",
      headRefName: `eng-${100 + i}-change`,
    }));
    // Based on a pull request the page left out.
    page[0] = { number: 100, baseRefName: "eng-1-older", headRefName: "x" };
    const full = online("repository:\n  base_branch: main\n", {
      "--state open": JSON.stringify(page),
    });
    expect(full.facts.stacked_open_pulls).toBe("at least 0");
    expect(ids(full)).toContain("unchecked:stacked-open-pulls");
    expect(ids(full)).not.toContain("contradiction:pull_requests.stacking");

    // Below the limit the page is complete: an unknown base is not a stack.
    const partial = online("repository:\n  base_branch: main\n", {
      "--state open": JSON.stringify(page.slice(0, 199)),
    });
    expect(partial.facts.stacked_open_pulls).toBe("0");
    expect(ids(partial)).not.toContain("unchecked:stacked-open-pulls");
  });

  test("list fields of the wrong type are reported, not fatal", () => {
    const report = online(
      "repository:\n  base_branch: main\nreview:\n  bots: [5]\nci:\n  required_checks: [7]\npull_requests:\n  labels: [3]\n",
    );
    expect(ids(report, "error")).toContain("type:review.bots");
    expect(report.forge).toBe("checked");
  });

  test("a reviewer seen on recent pull requests is suggested when none is declared", () => {
    const report = online("repository:\n  base_branch: main\n");
    expect(ids(report)).toContain("suggestion:review.bots:example-review");
    expect(ids(report)).not.toContain("suggestion:review.bots:a-person");
    // Undeclared stacking reads as none: a suggestion, not a contradiction.
    expect(
      report.findings.find(
        (f) => f.id === "contradiction:pull_requests.stacking",
      )?.severity,
    ).toBe("suggestion");
  });

  test("a suggested reviewer gains [bot] only when the forge says it is a bot, and keeps its login only when the forge says it is not", () => {
    const report = online("repository:\n  base_branch: main\n", {
      "--state merged": pulls(
        ["build"],
        ["example-review", "alice-review", "other-review"],
      ),
      "users/alice-review[bot]": "!gh: Not Found (HTTP 404)",
      "users/other-review[bot]": "!HTTP 502: Bad Gateway",
    });
    const value = (key: string) =>
      report.suggestions.find((s) => s.key === key)?.value;
    expect(value("example-review")).toEqual(["example-review[bot]"]);
    expect(value("alice-review")).toEqual(["alice-review"]);
    // A lookup that failed confirms nothing: no value, and the login is unchecked.
    expect(value("other-review")).toBeUndefined();
    expect(ids(report)).toContain("unchecked:review.bots:other-review");
    expect(ids(report)).not.toContain("suggestion:review.bots:other-review");
  });

  test("the repository's name and its stacking are suggested only where the file leaves them unset", () => {
    const unset = online("repository:\n  base_branch: main\n");
    const field = (r: Report, name: string) =>
      r.suggestions.find((s) => s.field === name);
    expect(field(unset, "review.repo_slug")).toMatchObject({
      value: "example/web",
      evidence: "the forge names this repository example/web",
    });
    expect(ids(unset)).toContain("suggestion:review.repo_slug");
    expect(field(unset, "pull_requests.stacking")?.value).toBe("branch");
    // The value answers the finding that reports the unset field, which keeps its id and message.
    expect(ids(unset).filter((id) => id.includes("stacking"))).toEqual([
      "contradiction:pull_requests.stacking",
    ]);
    expect(
      unset.findings.find(
        (f) => f.id === "contradiction:pull_requests.stacking",
      ),
    ).toEqual({
      id: "contradiction:pull_requests.stacking",
      severity: "suggestion",
      message:
        "1 open pull request(s) are based on another open pull request's branch, not main (#8 → eng-7-change), but pull_requests.stacking is unset (none): declare native or branch, or stop stacking",
    });
    const added = load(unset.draft ?? "") as Record<string, unknown>;
    expect(checkConfig(added, loadSchema())).toEqual([]);
    expect(added).toMatchObject({
      review: { repo_slug: "example/web" },
      pull_requests: { stacking: "branch" },
    });

    const set = online(`repository:
  base_branch: main
review:
  repo_slug: example/web
pull_requests:
  stacking: none
`);
    expect(set.suggestions.map((s) => s.field)).not.toContain(
      "review.repo_slug",
    );
    expect(set.suggestions.map((s) => s.field)).not.toContain(
      "pull_requests.stacking",
    );
    expect(
      set.findings.find((f) => f.id === "contradiction:pull_requests.stacking"),
    ).toMatchObject({
      severity: "warning",
      message: expect.stringContaining("pull_requests.stacking is none:"),
    });
    expect(set.draft ?? "").not.toContain("repo_slug");
  });

  test("no stacked pull request, no stacking value; a declined contradiction drops it", () => {
    const flat = online("repository:\n  base_branch: main\n", {
      "--state open": JSON.stringify([
        { number: 7, baseRefName: "main", headRefName: "eng-7-change" },
        { number: 9, baseRefName: "release-1.x", headRefName: "backport-fix" },
      ]),
    });
    expect(flat.suggestions.map((s) => s.field)).not.toContain(
      "pull_requests.stacking",
    );
    const declined = online("repository:\n  base_branch: main\n", undefined, {
      ".config/jig-audit.yaml": `version: 1
plugin_version: 0.13.0
date: 2026-01-02
commit: abc
criteria: {}
declined:
  - refs: [config/contradiction:pull_requests.stacking]
    reason: The stacks are short-lived experiments.
    revisit_when: Stacks reach review.
`,
    });
    expect(declined.declined.map((d) => d.finding.id)).toEqual([
      "contradiction:pull_requests.stacking",
    ]);
    expect(declined.suggestions.map((s) => s.field)).not.toContain(
      "pull_requests.stacking",
    );
    expect(declined.draft ?? "").not.toContain("stacking");
  });

  test("branch stacking warns when merged branches are kept", () => {
    const report = online(
      "repository:\n  base_branch: main\npull_requests:\n  stacking: branch\n",
    );
    expect(ids(report)).toContain("contradiction:delete-branch-on-merge");
  });

  test("unreadable labels and no merged pull requests are unchecked", () => {
    const report = online(
      "repository:\n  base_branch: main\npull_requests:\n  labels: [agent-authored]\n",
      { "label list": "!HTTP 403", "--state merged": "[]" },
    );
    expect(ids(report)).toContain("unchecked:pull_requests.labels");
    expect(ids(report)).toContain("unchecked:merged-pulls");
  });

  test("a branch anyone can see is unprotected counts as known", () => {
    const report = online("repository:\n  base_branch: main\n", {
      "branches/main/protection": "!HTTP 404: Not Found",
      "rules/branches/main": "[]",
      "api repos/example/web/branches/main": JSON.stringify({
        protected: false,
      }),
    });
    expect(report.facts.branch_protection).toBe(
      "none: no branch protection and no ruleset",
    );
    expect(
      report.findings.find((f) => f.id === "fact:no-required-checks")?.message,
    ).toStartWith("main is unprotected (no branch protection and no ruleset)");
    // Protected, but with no required check: said apart from unprotected.
    const unchecked = online("repository:\n  base_branch: main\n", {
      "branches/main/protection": JSON.stringify({}),
      "rules/branches/main": "[]",
    });
    expect(unchecked.facts.branch_protection).toBe("requires no checks");
    expect(
      unchecked.findings.find((f) => f.id === "fact:no-required-checks")
        ?.message,
    ).toStartWith("main is protected but requires no status checks");
  });

  test("the repository's file is judged alone; this machine's layers are reported", () => {
    const home = mkdtempSync(join(tmpdir(), "jig-home-"));
    // Merged with the repository's file, this would make the review skill refuse it.
    writeFileSync(
      join(home, "jig.yaml"),
      "review:\n  sticky_marker: 5\ndrive:\n  reviews_drafts: true\ngates:\n  command: make check\n",
    );
    const { report } = fit(
      { ".config/jig.yaml": 'review:\n  bots: ["a[bot]"]\n' },
      ["--offline"],
      cleanEnv({ JIG_HOME: home, JIG__REVIEW__STICKY_MARKER: "x" }),
    );
    expect(ids(report, "error")).toEqual([]);
    const user = report.findings.find((f) => f.id === "fact:user-layer");
    expect(user?.message).toContain(
      "review.sticky_marker, drive.reviews_drafts",
    );
    expect(user?.message).not.toContain("review.bots");
    const layer = report.findings.find(
      (f) => f.id === "fact:environment-layer",
    );
    expect(layer?.message).toContain("except for the tracker check");
    // A field that describes one repository makes every skill refuse the user file.
    expect(
      report.findings.find((f) => f.id === "fact:user-layer-refused")?.message,
    ).toContain("sets gates.command,");
  });

  test("a forge that cannot be read is unchecked, never passing", () => {
    const report = online("repository:\n  base_branch: main\n", {
      "repo view": "!HTTP 401: bad credentials",
    });
    expect(report.forge).toBe("unchecked");
    expect(ids(report)).toContain("unchecked:forge");
    const protectedUnknown = online("repository:\n  base_branch: main\n", {
      "branches/main/protection": "!HTTP 403: forbidden",
    });
    expect(protectedUnknown.facts.branch_protection).toStartWith("unchecked");
  });

  test("an unconfigured repository gets a whole starter file from what it shows", () => {
    const dir = repo({
      "package.json": '{"scripts":{"test":"true"}}',
      "docs/change-areas.yaml": "areas: {}\n",
    });
    const env = cleanEnv({ PATH: withPath(fakeGh(dir, answers())) });
    const run = runScript("config-fit.ts", ["--json"], dir, env);
    const report = JSON.parse(run.out) as Report;
    expect(report.suggestions.map((s) => s.field)).toEqual([
      "review.bots",
      "pull_requests.stacking",
      "review.repo_slug",
      "issue_tracker.adapter",
      "issue_tracker.team",
      "drive.change_areas_catalog",
      "gates.command",
    ]);
    const draft = report.draft ?? "";
    expect(draft).toStartWith("# Jig configuration for this repository");
    expect(draft).toContain(
      "# Generated by /jig:audit config-fit; review before committing.",
    );
    expect(draft).toContain(`review:
  # example-review reviewed 3 of the last 3 merged pull requests
  bots: ["example-review[bot]"]
  # the forge names this repository example/web
  repo_slug: example/web
pull_requests:
  # 1 open pull request(s) are based on another open pull request's branch, not main (#8 → eng-7-change): base-branch chaining; native instead if they are linked as a GitHub stack
  stacking: branch
issue_tracker:
  # ENG-<n> issue keys in 3 of the last 3 merged pull requests
  adapter: linear
  # ENG-<n> issue keys in 3 of the last 3 merged pull requests
  team: ENG
drive:
  # docs/change-areas.yaml is tracked and named like a change-area catalog
  change_areas_catalog: docs/change-areas.yaml
gates:
  # package.json defines a "test" script
  command: "npm run test"
`);
    const parsed = load(draft) as Record<string, unknown>;
    expect(checkConfig(parsed, loadSchema())).toEqual([]);
    expect(parsed).toEqual({
      review: { bots: ["example-review[bot]"], repo_slug: "example/web" },
      issue_tracker: { adapter: "linear", team: "ENG" },
      pull_requests: { stacking: "branch" },
      drive: { change_areas_catalog: "docs/change-areas.yaml" },
      gates: { command: "npm run test" },
    });
    // The finding ids and messages stay as they were.
    expect(ids(report)).toContain("suggestion:review.bots:example-review");
    expect(ids(report)).toContain("suggestion:issue_tracker.team");
    // The Markdown report shows the same draft in its own section.
    const text = runScript("config-fit.ts", [], dir, env).out;
    expect(text).toContain(
      `## Starter configuration\n\n\`\`\`yaml\n${draft}\`\`\``,
    );
  });

  test("a configured repository gets only the fields it does not set", () => {
    const report = online(`repository:
  base_branch: main
gates:
  command: "true"
`);
    expect(report.draft).toStartWith("# Add to .config/jig.yaml:\nreview:\n");
    expect(report.draft).not.toContain("gates:");
    expect(report.draft).not.toContain("repository:");
    const added = load(report.draft ?? "") as Record<string, unknown>;
    expect(added).toEqual({
      review: { bots: ["example-review[bot]"], repo_slug: "example/web" },
      issue_tracker: { adapter: "linear", team: "ENG" },
      pull_requests: { stacking: "branch" },
    });
    expect(checkConfig(added, loadSchema())).toEqual([]);
  });

  test("a tracker without credentials cannot be reached", () => {
    const dir = repo({
      ".config/jig.yaml":
        "repository:\n  base_branch: main\nissue_tracker:\n  adapter: linear\n  team: ENG\n",
    });
    const bin = fakeGh(dir, answers());
    // Only the fake gh and the system tools: no tracker client, no credential.
    const env = cleanEnv({ PATH: `${bin}:/usr/bin:/bin` });
    const report = JSON.parse(
      runScript("config-fit.ts", ["--json"], dir, env).out,
    ) as Report;
    expect(
      report.findings.find((f) => f.id === "derivation:issue_tracker")?.message,
    ).toContain("cannot be reached");
  });
  describe("a configured repository without a tracker section", () => {
    /**
     * The tracker finding, and config-fit's exit status, when it runs in
     * `cwd` on the repository `JIG_CONSUMER_ROOT` names (the working
     * directory when unset), the fake forge answering GraphQL with
     * `graphql`, with `extra` set.
     */
    function trackerFinding(
      graphql: string,
      cwd?: string,
      extra: Record<string, string> = {},
    ): { finding: Report["findings"][number] | undefined; code: number } {
      const dir = repo({
        ".config/jig.yaml": "repository:\n  base_branch: main\n",
      });
      git(dir, "remote", "add", "origin", "https://github.com/example/web.git");
      const bin = fakeGh(dir, { ...answers(), "api graphql": graphql });
      const env = cleanEnv({
        PATH: withPath(bin),
        ...(cwd === undefined ? {} : { JIG_CONSUMER_ROOT: dir }),
        ...extra,
      });
      const run = runScript("config-fit.ts", ["--json"], cwd ?? dir, env);
      const { findings } = JSON.parse(run.out) as Report;
      const finding = findings.find((f) => f.id === "derivation:issue_tracker");
      return { finding, code: run.code };
    }
    // The repository answers; its issue #1 is one no issue read can parse,
    // so a probe that read an issue would fail.
    const REACHED = JSON.stringify({
      data: { repository: { id: "R_1", issue: { number: 1 } } },
    });

    test("probes the audited repository, reading no issue", () => {
      expect(trackerFinding(REACHED).finding).toBeUndefined();
      // The working directory has no origin remote; the audited one does.
      expect(trackerFinding(REACHED, repo({})).finding).toBeUndefined();
    });

    // Each fails the audit. Only the first forge fails, so only a probe of
    // the default tracker passes the rest; Linear answers through the fake
    // client fakeGh installs, never a real one.
    test.each([
      ["!fake forge: no answer", {}, /github tracker .*fake forge/],
      [
        REACHED,
        { ADAPTER: "linear", TEAM: "ENG" },
        /linear tracker .*fake linear/,
      ],
      [REACHED, { ADAPTER: "[x" }, /every skill here refuses to run/],
      [REACHED, { ADAPTER: "nonesuch" }, /'nonesuch' is not supported/],
    ] as const)("%s with %o is an error: %p", (graphql, tracker, message) => {
      const layer = Object.fromEntries(
        Object.entries(tracker).map(([k, v]) => [
          `JIG__ISSUE_TRACKER__${k}`,
          v,
        ]),
      );
      const r = trackerFinding(graphql, undefined, {
        JIG_USER_LAYER: "off",
        ...layer,
      });
      expect(r.finding?.severity).toBe("error");
      expect(r.finding?.message).toMatch(message);
      expect(r.code).toBe(1);
    });
  });

  test("the forge's default branch wins over a stale origin/HEAD, which is warned", () => {
    const stale = repo({ ".config/jig.yaml": 'gates:\n  command: "true"\n' });
    withOrigin(stale, { main: null, develop: null }, "main");
    const report = onlineIn(stale, {
      "repo view": JSON.stringify({
        nameWithOwner: "example/web",
        defaultBranchRef: { name: "develop" },
      }),
    });
    expect(report.facts.integration_branch).toBe("develop");
    expect(report.facts.integration_branch_source).toBe(
      "the forge's default branch",
    );
    expect(
      report.findings.find((f) => f.id === "fact:origin-head-differs"),
    ).toMatchObject({
      severity: "warning",
      message: expect.stringContaining("git remote set-head origin --auto"),
    });

    const agreeing = repo({
      ".config/jig.yaml": 'gates:\n  command: "true"\n',
    });
    withOrigin(agreeing, { main: null }, "main");
    const same = onlineIn(agreeing);
    expect(same.facts.integration_branch).toBe("main");
    expect(ids(same)).not.toContain("fact:origin-head-differs");

    // A declared branch is the integration branch whatever the forge says.
    const declared = repo({
      ".config/jig.yaml": "repository:\n  base_branch: main\n",
    });
    withOrigin(declared, { main: null, develop: null }, "main");
    const kept = onlineIn(declared, {
      "repo view": JSON.stringify({
        nameWithOwner: "example/web",
        defaultBranchRef: { name: "develop" },
      }),
    });
    expect(kept.facts.integration_branch).toBe("main");
    expect(ids(kept)).not.toContain("fact:origin-head-differs");
  });

  test("the tracker team counts keys in pull requests, commit subjects and branches, per source", () => {
    const dir = repo({ ".config/jig.yaml": 'gates:\n  command: "true"\n' });
    for (const n of [1, 2, 3, 4, 5]) commit(dir, `fix: change ${n} (OPS-${n})`);
    withOrigin(dir, { main: null, "ops-6-more": null, "feature/OPS-7": null });
    const report = onlineIn(dir);
    const team = report.suggestions.find(
      (s) => s.field === "issue_tracker.team",
    );
    expect(team?.value).toBe("OPS");
    // The merged pull requests carry ENG keys; the history outweighs them.
    expect(team?.evidence).toBe(
      "OPS-<n> issue keys in 5 of the last 6 commit subjects on origin/main, 2 of the 2 most recent branches on origin (3 key(s) of other teams)",
    );

    // Keys split between teams settle nothing.
    const split = repo({ ".config/jig.yaml": 'gates:\n  command: "true"\n' });
    for (const n of [1, 2, 3]) commit(split, `fix: change ${n} (OPS-${n})`);
    withOrigin(split, { main: null });
    expect(onlineIn(split).suggestions.map((s) => s.field)).not.toContain(
      "issue_tracker.team",
    );
  });

  test("a reviewer-looking check that ran while no reviewer is named is warned", () => {
    const unnamed = online("repository:\n  base_branch: main\n", {
      "--state merged": pulls(["build", "AI review"], []),
    });
    expect(
      unnamed.findings.find(
        (f) => f.id === "contradiction:review.reviewer-unnamed",
      ),
    ).toMatchObject({
      severity: "warning",
      message: expect.stringContaining(
        '"AI review" ran on 3 of the last 3 merged pull requests',
      ),
    });
    const message = (checks: string[]) =>
      online("repository:\n  base_branch: main\n", {
        "--state merged": pulls(checks, []),
      }).findings.find((f) => f.id === "contradiction:review.reviewer-unnamed")
        ?.message ?? "";
    // The default pattern matches, but the drive applies it only once a reviewer is named.
    expect(message(["AI review"])).toContain(
      "matched case-insensitively) matches it, so if a drive should wait for its findings, setting review.reviewer_app to the app that posts it is enough",
    );
    expect(message(["Claude code review"])).toContain(
      'does not match "Claude code review", so if a drive should wait for its findings, set review.reviewer_check_pattern',
    );
    // A skipped check did not run: a dormant reviewer arm is not a reviewer.
    const skipped = online("repository:\n  base_branch: main\n", {
      "--state merged": JSON.stringify(
        JSON.parse(pulls(["build"], [])).map((p: Record<string, unknown>) => ({
          ...p,
          statusCheckRollup: [{ name: "AI review", conclusion: "SKIPPED" }],
        })),
      ),
    });
    expect(ids(skipped)).not.toContain("contradiction:review.reviewer-unnamed");
    // Plain checks are no reviewer.
    expect(ids(online("repository:\n  base_branch: main\n"))).not.toContain(
      "contradiction:review.reviewer-unnamed",
    );
  });

  test("a named reviewer that posted on no recent pull request is warned", () => {
    const silent = (review: string, over?: Record<string, string>) =>
      ids(online(`repository:\n  base_branch: main\nreview:\n${review}`, over));
    expect(silent("  reviewer_app: ghost-app\n")).toContain(
      "contradiction:review.reviewer",
    );
    expect(silent('  reviewer_check_pattern: "^Claude review$"\n')).toContain(
      "contradiction:review.reviewer",
    );
    // A review by the app, or a check its pattern matches, shows it posts.
    expect(silent("  reviewer_app: example-review\n")).not.toContain(
      "contradiction:review.reviewer",
    );
    expect(
      silent('  reviewer_check_pattern: "^Claude review$"\n', {
        "--state merged": pulls(["Claude review"], []),
      }),
    ).not.toContain("contradiction:review.reviewer");
    expect(
      silent("  reviewer_app: ghost-app\n", {
        "--state merged": pulls(["AI review (shadow)"], []),
      }),
    ).not.toContain("contradiction:review.reviewer");
    // A known app is matched by its own check name.
    expect(
      silent("  reviewer_app: coderabbitai\n", {
        "--state merged": pulls(["CodeRabbit"], []),
      }),
    ).not.toContain("contradiction:review.reviewer");
    expect(
      silent("  reviewer_app: coderabbitai\n", {
        "--state merged": pulls(["AI review (shadow)"], []),
      }),
    ).toContain("contradiction:review.reviewer");
  });

  test("the gate is compared with the jobs behind the required checks", () => {
    const workflow = `on: [pull_request]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: bun run build
  other:
    runs-on: ubuntu-latest
    steps:
      - run: bun run other
`;
    const report = online(
      "repository:\n  base_branch: main\ngates:\n  command: bun run lint\n",
      undefined,
      {
        ".github/workflows/ci.yml": workflow,
        "package.json":
          '{"scripts":{"lint":"true","build":"true","other":"true"}}',
      },
    );
    const finding = report.findings.find(
      (f) => f.id === "suggestion:gates.command:ci",
    );
    // The branch requires "build" and "lint": only the build job is compared.
    expect(finding?.message).toContain(
      "`bun run build` (.github/workflows/ci.yml, job build)",
    );
    expect(finding?.message).not.toContain("bun run other");
  });
});
