/** A bulk choice must reach only the keys of the decision the person read. */
import { afterEach, expect, it } from "bun:test";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { parkAnswers } from "../../skills/drive-pr/scripts/lib/driver/park-answers.ts";
import {
  comment,
  digestOf,
  framedLedger,
  framedPark,
  ledgerOn,
  pullRequest,
  REPO,
  type SendWorld,
  sendWorld,
} from "./send-fixtures.ts";

let current: SendWorld | null = null;
afterEach(() => {
  current?.close();
  current = null;
});

const address = `drive@${REPO}#12`;
const note = "only when it's ready";
const choice = ["--all", "--choose", "Remove", "--note", note];
const token = (stdout: string) =>
  /--decision-set ([0-9a-f]{12})/.exec(stdout)?.[1] ?? "";

function setup() {
  const w = sendWorld();
  current = w;
  const shared = [framedPark("A", "scope"), framedPark("B", "scope")];
  const show = (items: typeof shared) =>
    pullRequest(w, 12, [], [ledgerOn(701, framedLedger(12, items))]);
  return { w, shared, show };
}

it("sends a shared choice and note, leaving a different decision with the same option name alone", async () => {
  const { w, shared, show } = setup();
  const parked = [framedPark("other", "next-item"), ...shared];
  show(parked);
  const args = [address, "answer", "B", ...choice];
  const dry = await w.send([...args, "--dry-run"]);
  expectSpawnExit(dry, 0);
  expect(dry.stdout).toContain("other (next-item): a different decision");
  expect(dry.stdout).toContain(
    `answer B --all --choose Remove --note 'only when it'\\''s ready' --decision-set ${token(dry.stdout)}`,
  );
  expect(w.writes()).toEqual([]);
  const sent = await w.send([...args, "--decision-set", token(dry.stdout)]);
  expectSpawnExit(sent, 0);
  const bodies = w
    .writes()
    .map((args) => args.find((a) => a.startsWith("body="))?.slice(5) ?? "");
  expect(bodies.map((body) => body.split("\n").slice(0, 2))).toEqual(
    shared.map(({ key }) => [
      `answer ${key}: choose Remove [${digestOf("scope")}]`,
      `note ${key}: ${note}`,
    ]),
  );
  const read = await parkAnswers(
    12,
    parked,
    REPO,
    bodies.map((body, i) => ({
      ...comment(702 + i, body, "owner", "OWNER", "2026-11-02T10:00:00Z"),
      authorRepositoryWriter: true,
    })),
  );
  if ("unreadable" in read) return expect.unreachable(read.unreadable);
  expect(read.waiting.map((v) => v.key)).toEqual(["other"]);
  expect(read.answered.map((v) => [v.key, v.answers[0]?.choice])).toEqual(
    shared.map(({ key }) => [
      key,
      expect.objectContaining({ option: "Remove", note, form: "choose" }),
    ]),
  );
});

it("accepts a single decision without a key and refuses ambiguity, a missing key or a changed set", async () => {
  const { w, shared, show } = setup();
  const args = [address, "answer", ...choice];
  show(shared);
  const dry = await w.send([...args, "--dry-run"]);
  expectSpawnExit(dry, 0);
  expect(token(dry.stdout)).toMatch(/^[a-f0-9]{12}$/);
  show([...shared, framedPark("C", "scope")]);
  const changed = await w.send([...args, "--decision-set", token(dry.stdout)]);
  expectSpawnExit(changed, 1);
  expect(changed.stderr).toContain("changed since");
  show([...shared, framedPark("D", "next-item")]);
  const ambiguous = await w.send([...args, "--dry-run"]);
  expectSpawnExit(ambiguous, 1);
  expect(ambiguous.stderr).toContain("more than one decision");
  const missing = await w.send([
    address,
    "answer",
    "missing",
    ...choice,
    "--dry-run",
  ]);
  expectSpawnExit(missing, 1);
  expect(missing.stderr).toContain("missing");
  expect(w.writes()).toEqual([]);
});

it("refuses a real send whose choice or note differs from the dry run", async () => {
  const { w, shared, show } = setup();
  show(shared);
  const args = [
    address,
    "answer",
    "--all",
    "--choose",
    "Remove",
    "--note",
    note,
  ];
  const dry = await w.send([...args, "--dry-run"]);
  expectSpawnExit(dry, 0);
  const set = token(dry.stdout);
  const differentChoice = await w.send([
    address,
    "answer",
    "--all",
    "--choose",
    "Keep",
    "--note",
    note,
    "--decision-set",
    set,
  ]);
  expectSpawnExit(differentChoice, 1);
  expect(differentChoice.stderr).toContain("changed since");
  const differentNote = await w.send([
    address,
    "answer",
    "--all",
    "--choose",
    "Remove",
    "--note",
    "now",
    "--decision-set",
    set,
  ]);
  expectSpawnExit(differentNote, 1);
  expect(differentNote.stderr).toContain("changed since");
  expect(w.writes()).toEqual([]);
});
