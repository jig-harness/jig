// Which command lines publish, and what each says it writes to, as the
// publication guard reads them without running anything.
import { describe, expect, test } from "bun:test";
import { commandPublication } from "../../../plugin/shared/outbound/publication.ts";

describe("which commands publish", () => {
  const publishes = (...argv: string[]) => commandPublication(argv, {});

  test("a gh command nobody listed counts as a write", () => {
    expect(publishes("gh", "new-thing", "now")).not.toBeNull();
    expect(publishes("/usr/bin/gh", "pr", "comment", "3")?.act).toBe(
      "gh pr comment",
    );
    expect(publishes("gh", "-R", "acme/app", "pr", "view")).toBeNull();
  });

  test("a field or an input makes a gh api call a write", () => {
    const route = "repos/acme/app/issues";
    expect(publishes("gh", "api", route)).toBeNull();
    for (const more of [
      ["-f", "title=x"],
      ["-ftitle=x"],
      ["--raw-field=title=x"],
      ["--input", "-"],
      ["-XPOST"],
      ["--method=POST"],
    ])
      expect(publishes("gh", "api", route, ...more)?.repositories).toEqual([
        "acme/app",
      ]);
  });

  test("resolves variables used by the mutation, including every label", () => {
    const document =
      "mutation($i: AddLabelsToLabelableInput!) { addLabelsToLabelable(input: $i) { clientMutationId } }";
    expect(
      commandPublication(["gh", "api", "graphql", "--input", "-"], {
        stdin: JSON.stringify({
          query: document,
          variables: {
            unusedId: "I_unused",
            i: {
              labelableId: "I_1",
              labelIds: ["LA_1", "LA_2"],
              clientMutationId: "not-a-node",
            },
          },
        }),
      })?.nodes,
    ).toEqual(["I_1", "LA_1", "LA_2"]);
  });

  test("help and a version are governed like every other unrecognised command", () => {
    expect(publishes("gh", "stack", "--version")).not.toBeNull();
    expect(publishes("gh", "pr", "comment", "--help")).not.toBeNull();
    expect(
      publishes("gh", "pr", "comment", "3", "--body", "--help"),
    ).not.toBeNull();
  });
  test("a push goes to its first argument, whatever its repository option says", () => {
    expect(
      publishes("git", "push", "--repo", "origin", "https://x.example/a/b.git")
        ?.destination,
    ).toBe("https://x.example/a/b.git");
    expect(publishes("git", "push", "--repo", "origin")?.destination).toBe(
      "origin",
    );
  });

  test("a push with inline configuration must prove its destination", () => {
    for (const option of [
      "-cremote.origin.pushurl=fixture",
      "--config-env=remote.origin.pushurl=FIXTURE",
    ]) {
      expect(
        publishes("git", option, "push", "origin")?.unreadable,
      ).toBeDefined();
    }
    expect(
      publishes("git", "-cuser.name=fixture", "push", "origin")?.unreadable,
    ).toBeUndefined();
  });
  test("a later absolute -C directory replaces an earlier one", () => {
    expect(publishes("git", "-C", "first", "-C", "/second", "push")?.cwd).toBe(
      "/second",
    );
  });
  test("an attached checkout option is accounted for before a push", () => {
    expect(publishes("git", "-C", "first", "-C/second", "push")?.cwd).toBe(
      "/second",
    );
  });
  test.each(["-it", "-iit", "-iq", "-iH", "-iX"])(
    "the value of an option grouped as %s is not taken for the address",
    (option) => {
      for (const value of ["repos/acme/app/issues/3/comments", "graphql"])
        expect(
          publishes(
            ...["gh", "api", option, value, "-XPOST"],
            "repos/acme/elsewhere/issues",
          ),
        ).toMatchObject({
          repositories: ["acme/elsewhere"],
          reachesTracker: true,
        });
    },
  );
  test("a method or a repository given twice hides nothing", () => {
    expect(
      publishes("gh", "api", "-XGET", "-XDELETE", "repos/acme/app/labels/x")
        ?.act,
    ).toBe("gh api DELETE");
    expect(
      publishes("gh", "pr", "close", "3", "-R", "acme/app", "-R", "acme/other")
        ?.repositories,
    ).toEqual(["acme/app", "acme/other"]);
  });
  test("refuses REST routes with a repository placeholder", () => {
    expect(
      publishes("gh", "api", "-X", "PATCH", "repos/{owner}/other/issues/1")
        ?.unreadable,
    ).toContain("unresolved repository placeholder");
  });
});
