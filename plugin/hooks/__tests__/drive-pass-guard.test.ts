import { expect, test } from "bun:test";
import {
  commandFromPayload,
  refusalFor,
  refusalFromPayload,
} from "../../shared/drive-pass-guard.ts";

const pass = { JIG_DRIVE_PASS_GUARD: "1" };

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
