/**
 * One permission check per author per run, and none for a comment that is
 * neither a drive ledger nor a takeover claim, whether the comments came from
 * the forge or from the hub's copy.
 */
import { expect, spyOn, test } from "bun:test";
import * as trusted from "../../../packages/harness/src/shared/trusted-authors.ts";
import { forgeRearmReader } from "../../../packages/harness/src/skills/drive-pr/lib/fleet-health-rearms.ts";
import * as forge from "../../../packages/harness/src/skills/drive-pr/lib/state/ledger-forge.ts";
import {
  ledgerFromState,
  LEDGER_MARKER,
  renderLedger,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/ledger.ts";
import { freshState } from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";

const { heldLedgerSnapshot } = forge;

function comment(id: number, login: string, body: string) {
  return {
    id,
    body,
    updated_at: "2026-09-05T00:00:00Z",
    author_association: "CONTRIBUTOR",
    user: { login },
  };
}

function countingTrust() {
  const asked: string[] = [];
  const memory = new Map<string, unknown>();
  const trust = trusted.repositoryAuthorTrust("o/r", {
    readPermission: async (_repo, login) => {
      asked.push(login);
      return "write";
    },
    permissionStore: {
      get: (key) => memory.get(key),
      set: (key, value) => void memory.set(key, value),
    },
  });
  return { asked, trust };
}

test("a held comment without a ledger or claim marker is never permission-checked", async () => {
  const { asked, trust } = countingTrust();
  const snapshot = await heldLedgerSnapshot(
    [comment(1, "chatty", "looks good to me"), comment(2, "other", "thanks")],
    "me",
    "o/r",
    trust,
  );
  expect(typeof snapshot).toBe("object");
  expect(asked).toEqual([]);
});

test("a login is checked once however many held listings it appears in", async () => {
  const { asked, trust } = countingTrust();
  const marked = (id: number) => comment(id, "driver", `${LEDGER_MARKER}\nx`);
  await heldLedgerSnapshot([marked(1), marked(2)], "me", "o/r", trust);
  await heldLedgerSnapshot([marked(3)], "me", "o/r", trust);
  expect(asked).toEqual(["driver"]);
});

test("the re-arm reader builds one trust for the whole run and reads a held listing without asking the forge", async () => {
  const login = spyOn(trusted, "readGitHubRepositoryLogin").mockResolvedValue(
    "me",
  );
  const { trust } = countingTrust();
  const build = spyOn(trusted, "repositoryAuthorTrust").mockReturnValue(trust);
  try {
    const read = forgeRearmReader("o/r");
    expect(await read(1, undefined, [comment(1, "x", "hello")])).toEqual([]);
    expect(await read(2, undefined, [comment(2, "x", "hello")])).toEqual([]);
    expect(build).toHaveBeenCalledTimes(1);
  } finally {
    login.mockRestore();
    build.mockRestore();
  }
});

test("a held listing with a real drive ledger gives its re-arm times without listing the forge's comments", async () => {
  const at = "2026-09-05T00:00:00Z";
  const rendered = renderLedger(
    ledgerFromState(
      {
        ...freshState(1),
        events: [{ at, round: 1, kind: "rearm", cause: "answered" }],
      },
      {
        generation: 1,
        driver: {
          actor: "worker",
          clone: "clone-a",
          heartbeat: at,
          state: "running",
        },
        narrative: [],
        claims: [],
      },
    ),
  );
  if ("error" in rendered) throw new Error(rendered.error);
  const login = spyOn(trusted, "readGitHubRepositoryLogin").mockResolvedValue(
    "maintainer",
  );
  const listed = spyOn(forge, "readLedgerSnapshot");
  try {
    const held = [
      {
        ...comment(1, "maintainer", rendered.body),
        author_association: "MEMBER",
      },
    ];
    expect(await forgeRearmReader("o/r")(7, undefined, held)).toEqual([at]);
    expect(listed).not.toHaveBeenCalled();
  } finally {
    login.mockRestore();
    listed.mockRestore();
  }
});
