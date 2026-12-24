import { expect, test } from "bun:test";
import {
  commandFromPayload,
  PASS_GUARD_ENV,
  refusalFor,
  refusalForArgv,
  refusalFromPayload,
} from "../../shared/drive-pass-guard.ts";
import { PASS_GUARD_ENV as HOOK_PASS_GUARD_ENV } from "../turn-budget-guard.ts";

const pass = { JIG_DRIVE_PASS_GUARD: "1" };
const SAFE_QUERY = "query { viewer { login } }";
const MERGE_QUERY =
  'mutation { mergePullRequest(input:{pullRequestId:"x"}) { pullRequest { merged } } }';
const RESOLVE_QUERY =
  'mutation { resolveReviewThread(input:{threadId:"t"}){ thread{ isResolved } } }';
const PLACEHOLDER_QUERY =
  'mutation { {repo}(input:{threadId:"t"}) { thread { isResolved } } }';

const safeRequest = JSON.stringify({ query: SAFE_QUERY });
const mergeRequest = JSON.stringify({ query: MERGE_QUERY });
const resolveRequest = JSON.stringify({ query: RESOLVE_QUERY });
test.each(["git push origin HEAD", "git -C /tmp/tree push origin HEAD"])(
  "a drive pass refuses a raw push (%s)",
  (command) => {
    expect(refusalFor(command, pass)).toBe(
      "drive pass guard: refusing direct git push; push only through guarded-push.ts",
    );
  },
);

test("the guard does not change a person's session", () => {
  expect(refusalFor("git push origin HEAD", {})).toBeNull();
  expect(refusalFor("git merge main", {})).toBeNull();
});

test("a drive pass refuses a git merge", () => {
  expect(refusalFor("git merge main", pass)).toBe(
    "drive pass guard: refusing direct git merge; use base-sync.ts for the local base merge",
  );
});

test.each([
  "gh pr merge 42",
  "glab mr merge 42",
  "gh api repos/example/project/pulls/42/merge --method PUT",
])("a drive pass refuses a forge merge (%s)", (command) =>
  expect(refusalFor(command, pass)).toBe(
    "drive pass guard: refusing direct forge merge; a person merges the pull request",
  ),
);

test("a drive pass can still read whether a pull request merged", () => {
  expect(
    refusalFor("gh api repos/example/project/pulls/42/merge", pass),
  ).toBeNull();
});

test("ordinary multiline tool calls inspect each command", () => {
  expect(refusalFor("git status\ngit push origin HEAD", pass)).toContain(
    "refusing direct git push",
  );
  expect(refusalFor("git merge --abort\ngh pr merge 42", pass)).toContain(
    "refusing direct forge merge",
  );
});

test("a heredoc is data and commands after its delimiter are still checked", () => {
  const prose = "cat <<'TEXT'\ngit push origin HEAD\nunfinished 'quote\nTEXT";
  expect(refusalFor(prose, pass)).toBeNull();
  expect(refusalFor(`${prose}\ngh pr merge 42\nprintf 'text'`, pass)).toContain(
    "refusing direct forge merge",
  );
});

test.each(["git merge --abort", "git -C /tmp/tree merge --quit"])(
  "merge cleanup remains available to a drive pass (%s)",
  (command) => expect(refusalFor(command, pass)).toBeNull(),
);

test("the payload parser handles both runtime command fields", () => {
  expect(
    commandFromPayload({ tool_input: { command: "git push origin HEAD" } }),
  ).toBe("git push origin HEAD");
  expect(commandFromPayload({ input: { command: "git merge main" } })).toBe(
    "git merge main",
  );
  expect(
    refusalFromPayload(
      { tool_input: { command: "git push origin HEAD" } },
      pass,
    ),
  ).toBe(
    "drive pass guard: refusing direct git push; push only through guarded-push.ts",
  );
});

test("an unreadable shell payload is refused while a file tool is allowed", () => {
  expect(
    refusalFromPayload({ tool_name: "Bash", tool_input: {} }, pass),
  ).toContain("no readable command");
  expect(
    refusalFromPayload({ tool_name: "Read", tool_input: {} }, pass),
  ).toBeNull();
});

test.each([
  'bun "x/shared/command.ts" -- git push origin HEAD',
  'bun "x/shared/command.ts" -- gh pr merge 42',
  'bun "x/shared command/shared/command.ts" -- git -C "tree with spaces" push origin HEAD',
  'bun "x/shared/command.ts" git push origin HEAD',
])(
  "the governed command wrapper cannot bypass the pass guard (%s)",
  (command) => {
    expect(refusalFor(command, pass)).not.toBeNull();
  },
);

test.each([
  "if git push origin HEAD; then :; fi",
  "(git push origin HEAD)",
  "for x in 1; do git push origin HEAD; done",
  'echo "$(git push origin HEAD)"',
  "echo `git push origin HEAD`",
  "{ git push origin HEAD; }",
  "! git push origin HEAD",
  'echo "result: $(git push origin HEAD)"',
])("a drive pass refuses direct shell compound commands (%s)", (command) =>
  expect(refusalFor(command, pass)).toContain("refusing direct git push"),
);

test("a drive pass refuses gh api's implicit write method", () => {
  expect(
    refusalFor(
      "gh api repos/example/project/merges -f base=main -f head=branch",
      pass,
    ),
  ).toContain("refusing direct forge merge");
});

test.each([
  "gh api repos/example/project/merges -fbase=main -fhead=branch",
  "gh api repos/example/project/merges -Fbase=main -Fhead=branch",
  "gh api repos/example/project/merges --field=base=main --field=head=branch",
])("a drive pass refuses gh api attached write fields (%s)", (command) =>
  expect(refusalFor(command, pass)).toContain("refusing direct forge merge"),
);

test.each([
  "gh api repos/example/project/merges -if base=main -if head=branch",
  "gh api repos/example/project/merges -ifbase=main",
  "gh api repos/example/project/pulls/42/merge -iXPUT",
  "gh api repos/example/project/pulls/42/merge -iX PUT",
  "gh api repos/example/project/pulls/42/merge -X=PUT",
  'gh api repos/example/project/pulls/42/merge -X "$METHOD"',
  "gh api repos/example/project/pulls/42/merge $FLAGS",
  "gh api $FLAGS repos/example/project/pulls/42/merge",
])(
  "a drive pass refuses a write however its flags are spelled (%s)",
  (command) =>
    expect(refusalFor(command, pass)).toContain("refusing direct forge merge"),
);

test("an explicit GET remains readable even with gh api fields", () => {
  expect(
    refusalFor(
      "gh api repos/example/project/merges --method GET -f base=main",
      pass,
    ),
  ).toBeNull();
});

test("an unrelated executable cannot claim the governed wrapper shape", () => {
  expect(
    refusalFor('helper "x/shared/command.ts" -- git push origin HEAD', pass),
  ).toBeNull();
});

test.each([
  "cat <<EOF\n$(git push origin HEAD)\nEOF",
  'echo "$(if git push origin HEAD; then :; fi)"',
  "cat <<EOF\n'`git push origin HEAD`'\nEOF",
  "env -i git push origin HEAD",
  "sudo -u user git push origin HEAD",
  "bun shared/command.ts --cwd /tmp git push origin HEAD",
  "env -S 'git push origin HEAD'",
  "env -S git push origin HEAD",
  "bun shared/command.ts -- env git push origin HEAD",
  'echo "$(printf \'%s\' \\"$(git push origin HEAD)\\")"',
  'echo "$(true; git push origin HEAD)"',
  "cat <(git push origin HEAD)",
  "cat >(git push origin HEAD)",
  "echo `if git push origin HEAD; then :; fi`",
  'echo "`while git push origin HEAD; do :; done`"',
  "echo `env -S 'git push origin HEAD'`",
  "echo `(git push origin HEAD)`",
  "echo $(if git push origin HEAD; then :; fi)",
  "echo $(while git push origin HEAD; do :; done)",
  "(if git push origin HEAD; then :; fi)",
  "cat <(if git push origin HEAD; then :; fi)",
  "case x in x) git push origin HEAD;; esac",
  "time git push origin HEAD",
  "nohup git push origin HEAD",
])(
  "a drive pass refuses a push hidden behind syntax or a wrapper (%s)",
  (command) =>
    expect(refusalFor(command, pass)).toContain("refusing direct git push"),
);

test("a quoted heredoc remains data", () => {
  expect(
    refusalFor("cat <<'EOF'\n$(git push origin HEAD)\nEOF", pass),
  ).toBeNull();
});

test("a backtick inside single quotes remains data", () => {
  expect(refusalFor("echo '`git push origin HEAD`'", pass)).toBeNull();
});

test("a backtick inside double quotes remains executable", () => {
  expect(refusalFor("echo \"'`git push origin HEAD`'\"", pass)).toContain(
    "refusing direct git push",
  );
});

test("an apostrophe inside double quotes does not hide a substitution", () => {
  expect(refusalFor('echo "it\'s $(git push origin HEAD)"', pass)).toContain(
    "refusing direct git push",
  );
});

test.each([
  `echo "$(printf '%s' ')'; git push origin HEAD)"`,
  `echo "$(printf '%s' ")"; git push origin HEAD)"`,
  `echo "$(case x in x) git push origin HEAD;; esac)"`,
  'echo "$(# comment )\ngit push origin HEAD)"',
  "echo \"$(cat <<'EOF'\n)\nEOF\ngit push origin HEAD)\"",
  `echo "\${x:-$(git push origin HEAD)}"`,
  `echo "$(echo "\${x:-")"}"; git push origin HEAD)"`,
])(
  "quoted or nested syntax cannot terminate a substitution early (%s)",
  (command) => {
    expect(refusalFor(command, pass)).toContain("refusing direct git push");
  },
);

test(`quoted parenthesis inside a substitution still blocks forge merges`, () => {
  expect(
    refusalFor(`echo "$(printf '%s' ')'; gh pr merge 42)"`, pass),
  ).toContain("refusing direct forge merge");
});

test.each([
  ">/tmp/push.log git push origin HEAD",
  "> /tmp/push.log git push origin HEAD",
  "2>&1 >/tmp/push.log git push origin HEAD",
  "&>/tmp/push.log git push origin HEAD",
  "git >/tmp/push.log push origin HEAD",
  "git -C /tmp 2>/dev/null push origin HEAD",
  "FOO=1 >/tmp/push.log git push origin HEAD",
  'echo ok >"$(git push origin HEAD)"',
  'cat <<< "$(git push origin HEAD)"',
])(
  "redirections before or inside a command do not bypass the guard (%s)",
  (command) => {
    expect(refusalFor(command, pass)).toContain("refusing direct git push");
  },
);

test("leading redirections also block forge merges", () => {
  expect(refusalFor(">/tmp/merge.log gh pr merge 42", pass)).toContain(
    "refusing direct forge merge",
  );
});

test.each([
  "sh -c 'git push origin HEAD'",
  "sh -c - 'git push origin HEAD'",
  "bash --rcfile /tmp/rc -c 'git push origin HEAD'",
  "(( 1 << 2 ))\ngit push origin HEAD",
  "(( $(git push origin HEAD) ))",
  "f() { git push origin HEAD; }; f",
  "sudo env -S 'git push origin HEAD'",
  "sudo -Eu user git push origin HEAD",
  "env -S'git push origin HEAD'",
  "env -iS 'git push origin HEAD'",
  "env -S '-i git push origin HEAD'",
  "args=($(git push origin HEAD))",
  "'git' push origin HEAD",
  "bun --cwd /tmp shared/command.ts -- git push origin HEAD",
  "cat <<EOF\n'$(git push origin HEAD)'\nEOF",
])(
  "shell sub-invocations, arithmetic, functions, and quoted executables are guarded (%s)",
  (command) => {
    expect(refusalFor(command, pass)).toContain("refusing direct git push");
  },
);

test("shell -c and forge flags refuse forge merges and allow benign commands", () => {
  expect(refusalFor("bash -lc 'gh pr merge 42'", pass)).toContain(
    "refusing direct forge merge",
  );
  expect(refusalFor("gh -R example/project pr merge 42", pass)).toContain(
    "refusing direct forge merge",
  );
  expect(refusalFor("sh -eu -c 'echo ok'", pass)).toBeNull();
});

test.each([
  "echo '$(git push origin HEAD)'",
  "printf '%s\\n' '$(git push origin HEAD)'",
  "echo '<(git push origin HEAD)'",
  "echo '>(git push origin HEAD)'",
  "echo $'$(git push origin HEAD)'",
  `echo "$(printf '%s' ')')"`,
  "cat <<EOF\ngit push origin HEAD\nEOF",
  "cat <<EOF > notes.md\ngit push origin HEAD\nEOF",
  "cat <<EOF\n\\$(git push origin HEAD)\nEOF",
  "cat <<EOF\n\\`git push origin HEAD\\`\nEOF",
  "cat <<\\EOF\n$(git push origin HEAD)\nEOF",
  'cat <<< "git push origin HEAD"',
  "echo if git push origin HEAD",
  "gh api repos/example/project/merges -XGET -f base=main",
  "echo ok # ; git push origin HEAD",
  "args=(git push origin HEAD)",
  "command -v git",
  "sh <<'EOF'\necho ok\nEOF",
  "sh <<< 'echo ok'",
  "bash --version",
  "gh api graphql -f query='query { viewer { login } }'",
  "gh api graphql -f query='mutation { unresolveReviewThread(input:{threadId:\"t\"}){ thread{ isResolved } } }'",
  "gh api graphql -f query='mutation($body:String!){ addComment(input:{subjectId:\"x\",body:$body}){ clientMutationId } }' -f body='use resolve-thread.ts instead of resolveReviewThread'",
  "gh api repos/example/project/issues -f query=resolveReviewThread",
  'gh api graphql -f query=\'mutation { addComment(input:{subjectId:"x",body:"use resolveReviewThread only after replying"}){ clientMutationId } }\'',
  "gh api graphql -f query='query { viewer { login } } # resolveReviewThread'",
  "gh api graphql -f 'query=query resolveReviewThread { viewer { login } }'",
  "gh api graphql -f 'query=query mergePullRequest { viewer { login } }'",
  'gh api graphql -f \'query=mutation resolveReviewThread { addComment(input:{subjectId:"x",body:"ok"}) { clientMutationId } }\'',
  'gh api graphql -f \'query=mutation { resolveReviewThread: addComment(input:{subjectId:"x",body:"ok"}) { clientMutationId } }\'',
  "gh api graphql -f 'query=mutation($body:String!){ addComment(input:{subjectId:\"x\",body:$body}){ clientMutationId } }' -f body='mentions mergePullRequest'",
  "git commit -m 'alias.example is documented'",
  "git checkout alias.example",
  "git -C alias.dir status",
  "git config user.name alias.example",
  "git config -f alias.cfg user.name Example",
  "bun packages/harness/src/skills/resolve-review-comments/resolve-thread.ts PRRT_123",
])(
  "literal data, comments, non-command keywords, and read-only queries are allowed (%s)",
  (command) => {
    expect(refusalFor(command, pass)).toBeNull();
  },
);

test.each([
  "sh <<'EOF'\ngit push origin HEAD\nEOF",
  "sh <<EOF\ngit push origin HEAD\nEOF",
  "sh -s arg1 <<'EOF'\ngit push origin HEAD\nEOF",
  "sh <<'EOF'; echo done\ngit push origin HEAD\nEOF",
  "env sh <<'EOF'\ngit push origin HEAD\nEOF",
  "sh <<< 'git push origin HEAD'",
])("shell stdin heredocs and here-strings are inspected (%s)", (command) => {
  expect(refusalFor(command, pass)).toContain("refusing direct git push");
});

test.each([
  "echo 'git push origin HEAD' | sh",
  "echo 'gh pr merge 42' | bash -s",
  "sh < /tmp/commands.sh",
  "env bash < /tmp/commands.sh",
])("uninspectable shell stdin scripts fail closed (%s)", (command) => {
  expect(refusalFor(command, pass)).toContain(
    "uninspectable script from stdin",
  );
});

test.each([
  "gh api graphql -f query='mutation { mergePullRequest(input:{pullRequestId:\"x\"}) { pullRequest { merged } } }'",
  "gh api /graphql -F query='mutation { enablePullRequestAutoMerge(input:{pullRequestId:\"x\"}) { clientMutationId } }'",
  "gh api graphql -f 'query=mutation { ...F } fragment F on Mutation { mergePullRequest(input:{pullRequestId:\"x\"}) { pullRequest { merged } } }'",
  "gh api graphql -f 'query=mutation { ... { enablePullRequestAutoMerge(input:{pullRequestId:\"x\"}) { clientMutationId } } }'",
])("GraphQL merge mutations are refused (%s)", (command) => {
  expect(refusalFor(command, pass)).toContain("refusing direct forge merge");
});

test.each([
  "gh api graphql --input /dev/null/query.json",
  "gh api graphql -F query=@/dev/null/query.graphql",
  "gh api graphql --raw-field=query=@/dev/null/query.graphql",
])("unreadable GraphQL request documents are refused (%s)", (command) => {
  expect(refusalFor(command, pass)).toContain(
    "refusing a GraphQL request the guard could not read",
  );
});

test.each([
  [`gh api graphql --input - <<'EOF'\n${safeRequest}\nEOF`, null],
  [`gh api graphql --input=- <<< '${safeRequest}'`, null],
  [
    `gh api graphql --input - <<'EOF'\n${mergeRequest}\nEOF`,
    "refusing direct forge merge",
  ],
  [
    `gh api graphql --input - <<< '${mergeRequest}'`,
    "refusing direct forge merge",
  ],
] as const)(
  "stdin GraphQL request documents are inspected (%s)",
  (command, expected) => {
    const refusal = refusalFor(command, pass);
    if (expected === null) expect(refusal).toBeNull();
    else expect(refusal).toContain(expected);
  },
);

test.each([
  [`gh api graphql --input - <<'EOF'; echo done\n${safeRequest}\nEOF`, null],
  [`gh api graphql --input - <<'EOF' && echo done\n${safeRequest}\nEOF`, null],
  [
    `gh api graphql --input - <<'EOF'; echo done\n${mergeRequest}\nEOF`,
    "refusing direct forge merge",
  ],
  [
    `gh api graphql --input - <<EOF; echo done\n{"query":"${SAFE_QUERY}","variables":{"a":"$(git push)"}}\nEOF`,
    "refusing direct git push",
  ],
  [
    "gh api graphql --input - <<'EOF'; echo done",
    "refusing a GraphQL request the guard could not read",
  ],
  [
    "echo $(gh api graphql --input - <<'EOF')",
    "refusing a GraphQL request the guard could not read",
  ],
] as const)(
  "a heredoc read after its command's line is inspected (%s)",
  (command, expected) => {
    const refusal = refusalFor(command, pass);
    if (expected === null) expect(refusal).toBeNull();
    else expect(refusal).toContain(expected);
  },
);

test.each([
  `exec 0< /tmp/r.json; gh api graphql --input - 3<<< '${safeRequest}'`,
  `gh api graphql --input - 3<<'EOF'\n${safeRequest}\nEOF`,
  `gh api graphql --input - <<< '${safeRequest}' 0>&3`,
])("only descriptor 0 supplies a GraphQL request (%s)", (command) => {
  expect(refusalFor(command, pass)).toContain(
    "refusing a GraphQL request the guard could not read",
  );
});

test("an explicit descriptor 0 supplies a GraphQL request", () => {
  expect(
    refusalFor(`gh api graphql --input - 0<<< '${safeRequest}'`, pass),
  ).toBeNull();
});

test("a GraphQL request document built by an expansion in a heredoc is refused", () => {
  const command = `gh api graphql --input - <<EOF\n{"query":"${SAFE_QUERY} $OWNER"}\nEOF`;
  expect(refusalFor(command, pass)).toContain(
    "refusing a GraphQL request the guard could not read",
  );
});

test.each([
  "gh api graphql --input -",
  'echo \'{"query":"query { viewer { login } }"}\' | gh api graphql --input -',
  "gh api graphql -F query=@-",
])(
  "a hook GraphQL request reading foreign stdin is refused (%s)",
  (command) => {
    expect(refusalFor(command, pass)).toContain(
      "refusing a GraphQL request the guard could not read",
    );
  },
);

test.each([
  `gh api graphql --input - <<'EOF'\n${resolveRequest}\nEOF`,
  `gh api graphql --input - <<< '${resolveRequest}'`,
])(
  "a drive pass refuses direct GraphQL review-thread resolution in a request document (%s)",
  (command) => {
    expect(refusalFor(command, pass)).toBe(DIRECT_RESOLVE_REFUSAL);
  },
);

test.each([
  `gh api graphql --input - <<'EOF' < /tmp/merge.json\n${safeRequest}\nEOF`,
  `gh api graphql --input - <<< '' <<< '${safeRequest}'`,
  `gh api graphql --input - <<'EOF' <<< '${safeRequest}'\n\nEOF`,
])("the hook refuses competing GraphQL stdin redirections (%s)", (command) => {
  expect(refusalFor(command, pass)).toContain(
    "refusing a GraphQL request the guard could not read",
  );
});

test("a gh placeholder in a GraphQL request document is refused as unreadable", () => {
  expect(
    refusalFor(
      `gh api graphql --input - <<'EOF'\n${JSON.stringify({ query: PLACEHOLDER_QUERY })}\nEOF`,
      pass,
    ),
  ).toContain("built by an expansion");
});

test.each([
  'gh api graphql -f query="$QUERY"',
  "gh api graphql -f query=$QUERY",
  'gh api graphql -F query="$(cat /tmp/query.graphql)"',
  'gh api graphql --field="query=$QUERY"',
  'gh api graphql -fquery="$QUERY"',
  'gh api graphql -if query="$QUERY"',
  'gh api graphql -f "$FIELD"',
  'gh api graphql "$@"',
])("a GraphQL query built by an expansion fails closed (%s)", (command) => {
  expect(refusalFor(command, pass)).toContain(
    "GraphQL query built by an expansion",
  );
});

test.each([
  "gh api graphql -f query='query($o:String!){ repositoryOwner(login:$o){ id } }' -f o=\"$OWNER\"",
  'gh api graphql -f query="query(\\$o:String!){ viewer { login } }" -F o="$OWNER"',
  "gh api graphql -f query='query { viewer { login } }' --jq \"$FILTER\"",
  'gh api repos/example/project/issues -f title="$TITLE"',
])("expanded GraphQL variables and options are allowed (%s)", (command) => {
  expect(refusalFor(command, pass)).toBeNull();
});

test("excessive nesting fails closed instead of treating the command as clear", () => {
  const deepSub = `${"$(".repeat(36)}git push origin HEAD${")".repeat(36)}`;
  expect(refusalFor(`echo "${deepSub}"`, pass)).toContain(
    "inspection depth limit",
  );
  const deepEnv = `${"env ".repeat(36)}git push origin HEAD`;
  expect(refusalFor(deepEnv, pass)).toContain("inspection depth limit");
});

test.each([
  'sh <<< "$(cat /tmp/commands.sh)"',
  'bash <<< "$SCRIPT"',
  'bash -c "$(cat /tmp/commands.sh)"',
  `sh -c \${SCRIPT}`,
  "sh -c `cat /tmp/commands.sh`",
  "bash <(cat /tmp/commands.sh)",
  "sh <<EOF\n$(cat /tmp/commands.sh)\nEOF",
  "sh <<EOF; echo done\n$SCRIPT\nEOF",
])("a shell script built by an expansion fails closed (%s)", (command) => {
  expect(refusalFor(command, pass)).toContain("built by an expansion");
});

test.each([
  "bash -c 'echo \"$HOME\"'",
  "sh <<'EOF'\necho \"$HOME\"\nEOF",
  "sh <<EOF\necho \\$HOME costs 5$\nEOF",
  'bash -c "echo costs 5$"',
  "bash $SKILL_DIR/check.sh",
  "echo $'git\\x20push'",
])("literal scripts and expanded data are allowed (%s)", (command) => {
  expect(refusalFor(command, pass)).toBeNull();
});

test.each([
  "sh <<EOF\n\\$(git push origin HEAD)\nEOF",
  "bash -c $'git\\x20push origin HEAD'",
  "bash -c $'git\\040push origin HEAD'",
  "bash -c $'git\\u0020push origin HEAD'",
  "bash -c $'echo\\ngit push origin HEAD'",
  "$'\\x67it' push origin HEAD",
  "cat <<$END\ntext\n$END\ngit push origin HEAD",
])("a push is read as the shell rewrites it (%s)", (command) => {
  expect(refusalFor(command, pass)).toContain("refusing direct git push");
});

test.each(["--stdin-file", "--input"])(
  "a governed shell reading a file through %s fails closed",
  (option) => {
    const command = `bun shared/command.ts ${option} /tmp/commands.sh -- sh`;
    expect(refusalFor(command, pass)).toContain(
      "uninspectable script from stdin",
    );
  },
);

test.each([
  ["( ", " )"],
  ["case x in x) ", " ;; esac"],
  ["echo ${a:-", "}"],
  ["echo $((", "))"],
])("deeply nested %s constructs fail closed", (open, close) => {
  const command = `${open.repeat(5000)}git push${close.repeat(5000)}`;
  expect(refusalFor(command, pass)).toContain("inspection depth limit");
});

test.each([
  'gh api "$ENDPOINT" -f query="$QUERY"',
  'gh api -H "Accept: x" "$ENDPOINT" -f query="$QUERY"',
  'gh api "$ENDPOINT" -X PUT',
  'gh api "https://$HOST/graphql" -f query="$QUERY"',
  'gh api "repos/$REPO/pulls/42/merge" -X PUT',
  ['gh api "$', '{ENDPOINT}" -X PUT'].join(""),
  'gh api "$(cat endpoint)" -X PUT',
  "gh api `cat endpoint` -X PUT",
  'gh api "repos/o/r/pulls/42/$X/issues" -X PUT',
  'gh api "repos/$REPO/issues/42/comments" -f body=done',
])("an API write to an unreadable endpoint fails closed (%s)", (command) => {
  expect(refusalFor(command, pass)).toContain("built by an expansion");
});

test.each([
  'gh api "$ENDPOINT"',
  'gh api "repos/$REPO/pulls/42"',
  'gh api "repos/o/r/issues/42/comments" -f body="$BODY"',
  'gh api "repos/o/r/pulls?head=$HEAD" -X GET -f state=open',
])("reads and readable write targets stay allowed (%s)", (command) => {
  expect(refusalFor(command, pass)).toBeNull();
});

const RESOLVE_MUTATION =
  'mutation { resolveReviewThread(input:{threadId:"t"}){ thread{ isResolved } } }';
const DIRECT_RESOLVE_REFUSAL =
  "drive pass guard: refusing direct review-thread resolution; resolve threads only through resolve-thread.ts";
const ESCAPED_MUTATION = RESOLVE_MUTATION.replaceAll('"', '\\"');

test.each([
  `gh api graphql -f query='${RESOLVE_MUTATION}'`,
  "gh api /graphql -F query='mutation($id:ID!){ resolveReviewThread(input:{threadId:$id}){ thread{ isResolved } } }' -f id=PRRT_1",
  `gh api api/graphql -f query='${RESOLVE_MUTATION}'`,
  `gh api /api/graphql -f query='${RESOLVE_MUTATION}'`,
  `gh api https://api.github.com/graphql --field query='${RESOLVE_MUTATION}'`,
  `gh api https://ghe.example.com/api/graphql --raw-field=query='${RESOLVE_MUTATION}'`,
  `gh api graphql -fquery='${RESOLVE_MUTATION}'`,
  `gh api graphql -if query='${RESOLVE_MUTATION}'`,
  `gh api graphql -iF query='${RESOLVE_MUTATION}'`,
  `gh api --hostname ghe.example.com graphql -f query='${RESOLVE_MUTATION}'`,
  `eval 'gh api graphql -f query="${ESCAPED_MUTATION}"'`,
  `gh api graphql -f query='# """\n${RESOLVE_MUTATION}\n# """'`,
  `gh api graphql -f $'query=# comment\\r${ESCAPED_MUTATION}'`,
  "gh api graphql -f 'query=mutation{a:resolveReviewThread(input:{threadId:\"t\"}){thread{isResolved}}}'",
  `gh api graphql -f 'query=mutation { ... on Mutation { resolveReviewThread(input:{threadId:"t"}) { thread { isResolved } } } }'`,
  `gh api graphql -f 'query=mutation { ...F } fragment F on Mutation { resolveReviewThread(input:{threadId:"t"}) { thread { isResolved } } }'`,
  `sh -c 'gh api graphql -f query="${ESCAPED_MUTATION}"'`,
  `env gh api graphql -f query='${RESOLVE_MUTATION}'`,
  `bun shared/command.ts -- gh api graphql -f query='${RESOLVE_MUTATION}'`,
  `sh <<'EOF'\ngh api graphql -f query='${RESOLVE_MUTATION}'\nEOF`,
])(
  "a drive pass refuses direct GraphQL review-thread resolution (%s)",
  (command) => {
    expect(refusalFor(command, pass)).toBe(DIRECT_RESOLVE_REFUSAL);
  },
);

test("a gh placeholder in a GraphQL query is refused as unreadable", () => {
  const command =
    "GH_REPO=example/resolveReviewThread gh api graphql -F 'query=mutation { {repo}(input:{threadId:\"t\"}) { thread { isResolved } } }'";
  expect(refusalFor(command, pass)).toContain("built by an expansion");
});

test("direct review-thread resolution stays allowed outside a drive pass and is refused through hook payloads inside one", () => {
  const command = `gh api graphql -f query='${RESOLVE_MUTATION}'`;
  expect(refusalFor(command, {})).toBeNull();
  expect(refusalFromPayload({ tool_input: { command } }, pass)).toBe(
    DIRECT_RESOLVE_REFUSAL,
  );
});

test("the flag is the one the turn-budget guard reads", () => {
  expect(PASS_GUARD_ENV).toBe(HOOK_PASS_GUARD_ENV);
});

test.each([
  ["null", null],
  ["array", []],
  ["string", "git status"],
  ["number", 42],
  ["boolean", true],
])(
  "a non-object JSON hook payload is refused inside a drive pass (%s)",
  (_label, payload) => {
    expect(refusalFromPayload(payload, pass)).toContain(
      "refusing an unreadable hook payload",
    );
    expect(refusalFromPayload(payload, {})).toBeNull();
  },
);

test("refusalForArgv enforces the same git and forge rules on direct invocations", () => {
  expect(refusalForArgv(["git", "push", "origin", "HEAD"], pass)).toContain(
    "refusing direct git push",
  );
  expect(
    refusalForArgv(["git", "-C", "/tmp/tree", "push", "origin", "HEAD"], pass),
  ).toContain("refusing direct git push");
  expect(refusalForArgv(["git", "merge", "main"], pass)).toContain(
    "refusing direct git merge",
  );
  expect(refusalForArgv(["git", "merge", "--abort"], pass)).toBeNull();
  expect(refusalForArgv(["git", "merge", "--quit"], pass)).toBeNull();
  expect(refusalForArgv(["gh", "pr", "merge", "42"], pass)).toContain(
    "refusing direct forge merge",
  );
  expect(refusalForArgv(["glab", "mr", "merge", "42"], pass)).toContain(
    "refusing direct forge merge",
  );
  expect(refusalForArgv(["hub", "pr", "merge", "42"], pass)).toContain(
    "refusing direct forge merge",
  );
  expect(
    refusalForArgv(
      ["gh", "api", "repos/example/project/pulls/42/merge", "-X", "PUT"],
      pass,
    ),
  ).toContain("refusing direct forge merge");
  expect(
    refusalForArgv(["gh", "api", "repos/example/project/pulls/42/merge"], pass),
  ).toBeNull();
  expect(
    refusalForArgv(
      [
        "gh",
        "api",
        "graphql",
        "-f",
        'query=mutation { mergePullRequest(input:{pullRequestId:"x"}) { pullRequest { merged } } }',
      ],
      pass,
    ),
  ).toContain("refusing direct forge merge");
  expect(
    refusalForArgv(
      ["gh", "api", "graphql", "--input", "/dev/null/q.json"],
      pass,
    ),
  ).toContain("refusing a GraphQL request the guard could not read");
  expect(
    refusalForArgv(
      ["gh", "api", "graphql", "-f", "query=query { viewer { login } }"],
      pass,
    ),
  ).toBeNull();
  expect(refusalForArgv(["git", "push", "origin", "HEAD"], {})).toBeNull();
});

// The scan for `alias.` narrows only where the guard knows what each argument
// means. Git runs every one of these spellings.
test.each([
  "git config --fil .git/config alias.p push",
  "git config set --comm note alias.p push",
  "git config --rename-sec user.p alias.p",
  "git config --rename-sec user Alias",
  'git config "$OPTION" alias.p push',
  "git $OPTIONS alias.p push",
  "git --attr-source HEAD config alias.p push",
  "git --shallow-file shallow -c alias.p=push p",
  "git clone -c alias.p=push https://example.com/a.git copy",
  "git clone --config alias.p=push https://example.com/a.git copy",
  "git submodule foreach git config alias.p push",
  "git for-each-repo --config=maintenance.repo config alias.p push",
  "hub clone -c alias.p=push example/project",
])("an alias key the guard cannot rule out is refused (%s)", (command) => {
  expect(refusalFor(command, pass)).toContain(
    "refusing a git alias.* configuration",
  );
});

test("a global git option's value is not read as the subcommand", () => {
  expect(refusalFor("git --attr-source HEAD push", pass)).toContain(
    "refusing direct git push",
  );
});

test.each([
  "graphql?query=mutation{mergePullRequest(input:{}){x}}",
  "graphql?a=b&query=mutation{merge%50ullRequest(input:{}){x}}",
  "graphql?%71uery=mutation{resolveReviewThread(input:{}){x}}",
  "/graphql?a=b;query[]=mutation{mergePullRequest(input:{}){x}}",
  "graphql?note=$NOTE",
])("a document in the endpoint's own query string is refused (%s)", (url) => {
  expect(refusalFor(`gh api "${url}" -X POST`, pass)).toContain(
    "the guard could not read",
  );
});

test("another parameter in the endpoint's query string is allowed", () => {
  expect(
    refusalFor(
      "gh api 'graphql?note=mergePullRequest' -f 'query=query { viewer { login } }'",
      pass,
    ),
  ).toBeNull();
});

test.each([
  "gh api graphql -f 'query[]=mutation { mergePullRequest(input:{}) { x } }'",
  "gh api graphql -f 'query=mutation { ...F } fragment F on Mutation { mergePullRequest(input:{}) { x } } fragment F on Mutation { addStar(input:{}) { x } }'",
])("an ambiguous GraphQL document is refused (%s)", (command) => {
  expect(refusalFor(command, pass)).toContain("the guard could not read");
});

test.each(["rename-section", "--rename-section"])(
  "refusalForArgv checks both git config %s operands",
  (rename) => {
    const pass = { JIG_DRIVE_PASS_GUARD: "1" };
    for (const sections of [
      ["Alias.example", "user.example"],
      ["user.example", "Alias.example"],
      ["user", "alias"],
    ]) {
      expect(
        refusalForArgv(["git", "config", rename, "--", ...sections], pass),
      ).toContain("refusing a git alias.* configuration");
    }
    expect(
      refusalForArgv(
        [
          "git",
          "config",
          rename,
          "--",
          "user.alias.example",
          "aliasing.example",
        ],
        pass,
      ),
    ).toBeNull();
  },
);

test("refusalForArgv reads a GraphQL request document from stdin", () => {
  const safeJson = JSON.stringify({ query: SAFE_QUERY });
  const mergeJson = JSON.stringify({ query: MERGE_QUERY });
  expect(
    refusalForArgv(
      ["gh", "api", "graphql", "--input", "-"],
      pass,
      () => safeJson,
    ),
  ).toBeNull();
  expect(
    refusalForArgv(
      ["gh", "api", "graphql", "--input", "-"],
      pass,
      () => mergeJson,
    ),
  ).toContain("refusing direct forge merge");
  expect(
    refusalForArgv(["gh", "api", "graphql", "--input", "-"], pass, () => null),
  ).toContain("refusing a GraphQL request the guard could not read");
  expect(
    refusalForArgv(["gh", "api", "graphql", "--input", "-"], pass),
  ).toContain("refusing a GraphQL request the guard could not read");
  // The shim permits the inline mutation used by resolve-thread.ts.
  expect(
    refusalForArgv(
      ["gh", "api", "graphql", "-f", `query=${RESOLVE_QUERY}`],
      pass,
    ),
  ).toBeNull();
});

test("refusalForArgv refuses git pull, inline git aliases, and hub's git-forwarded subcommands", () => {
  expect(refusalForArgv(["git", "pull"], pass)).toContain(
    "refusing direct git pull",
  );
  expect(
    refusalForArgv(["git", "-C", "/tmp/tree", "pull", "origin", "main"], pass),
  ).toContain("refusing direct git pull");
  expect(refusalForArgv(["git", "pull", "--rebase"], pass)).toContain(
    "refusing direct git pull",
  );
  expect(refusalForArgv(["git", "-c", "alias.p=push", "p"], pass)).toContain(
    "refusing a git alias.* configuration",
  );
  expect(refusalForArgv(["git", "config", "alias.m", "merge"], pass)).toContain(
    "refusing a git alias.* configuration",
  );
  expect(
    refusalForArgv(["git", "--config-env", "alias.p=ENV", "p"], pass),
  ).toContain("refusing a git alias.* configuration");
  // Attached spellings of the same configuration options, as git accepts both:
  // the alias definition never appears as a standalone `alias.*` argument.
  expect(refusalForArgv(["git", "-calias.p=push", "p"], pass)).toContain(
    "refusing a git alias.* configuration",
  );
  expect(
    refusalForArgv(["git", "--config-env=alias.p=ENV", "p"], pass),
  ).toContain("refusing a git alias.* configuration");
  expect(refusalForArgv(["hub", "-calias.p=push", "p"], pass)).toContain(
    "refusing a git alias.* configuration",
  );
  // Git folds the case of configuration section and variable names, so
  // `Alias.P` is the same key as `alias.p`: every casing is refused.
  expect(refusalForArgv(["git", "-c", "Alias.p=push", "p"], pass)).toContain(
    "refusing a git alias.* configuration",
  );
  expect(refusalForArgv(["git", "-c", "ALIAS.P=push", "p"], pass)).toContain(
    "refusing a git alias.* configuration",
  );
  expect(refusalForArgv(["git", "-cAlias.p=push", "p"], pass)).toContain(
    "refusing a git alias.* configuration",
  );
  expect(
    refusalForArgv(["git", "--config-env=Alias.p=V", "p"], pass),
  ).toContain("refusing a git alias.* configuration");
  expect(refusalForArgv(["git", "config", "Alias.p", "push"], pass)).toContain(
    "refusing a git alias.* configuration",
  );
  expect(
    refusalForArgv(
      ["git", "config", "set", "--global", "alias.p", "push"],
      pass,
    ),
  ).toContain("refusing a git alias.* configuration");
  expect(
    refusalForArgv(
      ["git", "config", "-f", "/tmp/cfg", "alias.p", "push"],
      pass,
    ),
  ).toContain("refusing a git alias.* configuration");
  expect(
    refusalForArgv(
      ["git", "config", "--global", "--", "alias.p", "push"],
      pass,
    ),
  ).toContain("refusing a git alias.* configuration");
  expect(refusalForArgv(["hub", "-cAlias.p=push", "p"], pass)).toContain(
    "refusing a git alias.* configuration",
  );
  // Arguments that merely start with `alias.` outside a config key position stay allowed.
  expect(
    refusalForArgv(
      ["git", "commit", "-m", "alias.example is documented"],
      pass,
    ),
  ).toBeNull();
  expect(refusalForArgv(["git", "checkout", "alias.example"], pass)).toBeNull();
  expect(
    refusalForArgv(["git", "config", "user.name", "alias.example"], pass),
  ).toBeNull();
  expect(
    refusalForArgv(
      ["git", "config", "-f", "alias.cfg", "user.name", "x"],
      pass,
    ),
  ).toBeNull();
  // `hub` forwards unknown subcommands to git, so the git rules apply to it.
  expect(refusalForArgv(["hub", "push", "origin", "HEAD"], pass)).toContain(
    "refusing direct git push",
  );
  expect(refusalForArgv(["hub", "merge", "main"], pass)).toContain(
    "refusing direct git merge",
  );
  expect(refusalForArgv(["hub", "pull", "origin", "main"], pass)).toContain(
    "refusing direct git pull",
  );
  expect(refusalForArgv(["hub", "-C", "/tmp/tree", "push"], pass)).toContain(
    "refusing direct git push",
  );
  // The escape hatch and safe calls are unchanged.
  expect(refusalForArgv(["git", "merge", "--abort"], pass)).toBeNull();
  expect(refusalForArgv(["git", "status"], pass)).toBeNull();
  expect(refusalForArgv(["git", "config", "user.name"], pass)).toBeNull();
  expect(refusalForArgv(["git", "pull"], {})).toBeNull();
});
