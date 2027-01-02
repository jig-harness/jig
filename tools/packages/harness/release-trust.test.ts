// Scope: the rules of trust by themselves: the form of a signed line, and
// which keys, releases and withdrawals count after any history of key
// changes. The last test walks random histories beside a second, simpler
// account of the same rules, and every byte is signed for real.
import { describe, expect, test } from "bun:test";
import {
  KEY_CHANGE,
  type NamedRelease,
  signerOf,
  trustFrom,
  WITHDRAWAL,
  withdrawalsIn,
  withdrawnProblem,
} from "../../../packages/harness/src/trust/keys.ts";
import {
  type Channel,
  checked,
  contactWarning,
  countsProblem,
  firstDay,
  type Known,
  learn,
  newestProblem,
} from "../../../packages/harness/src/trust/seen.ts";
import { linesOf } from "../../../packages/harness/src/trust/signed-line.ts";
import type { Outcome } from "../../../packages/harness/src/refusal.ts";
import { releaseNumber } from "../../../packages/harness/src/verb-values.ts";
import {
  keyChange,
  type Keys,
  makeKeys,
  signLine,
  withdrawal,
} from "./trust-fixture.ts";

const main = makeKeys();
const spare = makeKeys();
const next = { main: makeKeys(), spare: makeKeys() };
const FIRST = { mainKey: main.text, spareKey: spare.text };
const digest = (letter: string) => `sha256:${letter.repeat(64)}`;
const release = (sequence: number, letter = "a"): NamedRelease => ({
  sequence,
  digest: digest(letter),
});
const value = <T>(outcome: Outcome<T>): T => {
  if (!outcome.ok) throw new Error(outcome.reason);
  return outcome.value;
};
const reasonOf = (outcome: Outcome<unknown>): string =>
  outcome.ok ? "accepted" : outcome.reason;
const follow = (...lines: string[]) => trustFrom(FIRST, lines);

describe("a signed line", () => {
  const good = keyChange(1, main, next, spare, [release(3)]);

  test("as it is written it counts", () => {
    expect(value(follow(good)).main.text).toBe(next.main.text);
  });

  test.each([
    ["one character of its body", (l: string) => l.replace("leaked", "leaken")],
    [
      "a space that canonical JSON has not",
      (l: string) => l.replace(":", ": "),
    ],
    [
      "a field beside the signed body",
      (l: string) => l.replace("{", '{"a":1,'),
    ],
    [
      "its signature",
      (l: string) =>
        l.replace(
          /"value":"(.)/,
          (_all, first) => `"value":"${first === "/" ? "A" : "/"}`,
        ),
    ],
    ["the newline at its end", (l: string) => l.trimEnd()],
    ["a carriage return", (l: string) => l.replace("\n", "\r\n")],
    ["a second line in it", (l: string) => `${l}${l}`],
    ["a byte order mark", (l: string) => `\uFEFF${l}`],
    ["another number of its form", (l: string) => l.replace("/v1", "/v2")],
    [
      "the form of a withdrawal",
      (l: string) => l.replace("key-change", "withdrawal"),
    ],
  ])("changed in %s it does not", (_what, change) => {
    const changed = change(good);
    expect(changed).not.toBe(good);
    expect(follow(changed).ok).toBe(false);
  });

  test("a withdrawal's signature says nothing of a key change", () => {
    const notice = withdrawal([release(3)], spare);
    expect(follow(notice).ok).toBe(false);
    expect(withdrawalsIn(value(follow()), [good]).ok).toBe(false);
  });

  test.each([
    ["no reason", { reason: " " }],
    ["a reason of 301 characters", { reason: "a".repeat(301) }],
    ["a reason that ends its line", { reason: "a\nb" }],
    ["a reason that colours the terminal", { reason: "\u001b[31mred" }],
    ["a reason that turns the text around", { reason: "a\u202Eb" }],
    [
      "a reason that smears over other lines",
      { reason: `a${"\u0301".repeat(5)}` },
    ],
    ["a day that is none", { date: "2027-02-30" }],
    ["number 0", { number: 0 }],
    ["a release twice", { releases: [release(3), release(3, "b")] }],
    ["a release without a digest", { releases: [{ sequence: 3 }] }],
    ["a key that is none", { mainKey: "AAAA" }],
    ["one key twice", { spareKey: next.main.text }],
  ])("well signed, and refused for %s", (_what, edit) => {
    expect(follow(keyChange(1, main, next, spare, [], edit)).ok).toBe(false);
  });

  test("a field from later is passed over, and stays signed", () => {
    const line = keyChange(1, main, next, spare, [], { later: "yes" });
    expect(follow(line).ok).toBe(true);
    expect(follow(line.replace('"later":"yes"', '"later":"no!"')).ok).toBe(
      false,
    );
  });

  test("a withdrawal names one to 64 releases", () => {
    const trust = value(follow());
    const of = (count: number) =>
      withdrawalsIn(trust, [
        withdrawal(
          Array.from({ length: count }, (_, at) => release(at + 1)),
          main,
        ),
      ]).ok;
    expect([of(0), of(1), of(64), of(65)]).toEqual([false, true, true, false]);
  });

  test("a file that ends in the middle of a line is refused whole", () => {
    expect(value(linesOf(Buffer.from(""), "it"))).toEqual([]);
    expect(value(linesOf(Buffer.from("a\nb\n"), "it"))).toEqual(["a\n", "b\n"]);
    expect(linesOf(Buffer.from("a\nb"), "it").ok).toBe(false);
    expect(linesOf(Buffer.from([0xff, 0x0a]), "it").ok).toBe(false);
  });
});

test("a spare key signs no release, also not one that a key change replaced and whose list the change names", () => {
  const list = release(3);
  const trust = value(follow(keyChange(1, main, next, spare, [list])));
  expect(value(signerOf(trust, { ...list, keyId: main.id })).id).toBe(main.id);
  for (const { id } of [spare, next.spare])
    expect(reasonOf(signerOf(trust, { ...list, keyId: id }))).toContain(
      "signed with the spare key, which signs no release",
    );
});

test("a line of up to 1 MiB is read, counted in bytes", () => {
  const filled = (fill: string, bytes: number) => {
    const line = (pad: string) => keyChange(1, main, next, spare, [], { pad });
    const rest = bytes - Buffer.byteLength(line(""));
    const size = Buffer.byteLength(fill);
    return line(fill.repeat(Math.floor(rest / size)) + "a".repeat(rest % size));
  };
  for (const fill of ["a", "\u20ac"]) {
    const most = filled(fill, 1024 * 1024);
    expect(Buffer.byteLength(most)).toBe(1024 * 1024);
    expect(reasonOf(follow(most))).toBe("accepted");
    expect(reasonOf(follow(filled(fill, 1024 * 1024 + 1)))).toContain(
      "longer than 1048576 bytes",
    );
  }
});

describe("what a machine has seen", () => {
  const day1 = (): Known => value(firstDay(FIRST, "stable"));
  const none = { keyChanges: [], withdrawals: [] };

  test("the newest list may stay or rise, on each channel by itself", () => {
    const at = (channel: Channel, list: NamedRelease, known: Known) =>
      newestProblem(known, channel, list)?.reason ?? "fine";
    const known = checked(day1(), 5, { channel: "stable", list: release(5) });
    expect(at("stable", release(5), known)).toBe("fine");
    expect(at("stable", release(6), known)).toBe("fine");
    expect(at("stable", release(4), known)).toContain("release 5");
    expect(at("stable", release(5, "b"), known)).toContain(
      "two different lists with the release number 5",
    );
    expect(at("latest", release(1), known)).toBe("fine");
  });

  test("what a folder leaves out is no old copy, what it adds is learnt once", () => {
    const notice = withdrawal([release(3)], main);
    const seen = value(
      learn(day1(), { ...none, withdrawals: [notice] }, "folder"),
    );
    expect(value(learn(seen, none, "folder")).seen.withdrawals).toEqual([
      notice,
    ]);
    expect(reasonOf(learn(seen, none, "channel"))).toContain("leaves out 1");
    const again = value(
      learn(seen, { ...none, withdrawals: [notice] }, "channel"),
    );
    expect(again.seen.withdrawals).toEqual([notice]);
  });

  test("a withdrawal that can never count again is not kept", () => {
    const thief = Array.from({ length: 5 }, (_, at) =>
      withdrawal([release(50 + at)], main),
    );
    const before = value(
      learn(day1(), { ...none, withdrawals: thief.slice(0, 2) }, "channel"),
    );
    expect(before.seen.withdrawals).toHaveLength(2);
    const next = { main: makeKeys(), spare: makeKeys() };
    const own = withdrawal([release(3)], next.main);
    const keyChanges = [keyChange(1, main, next, spare)];
    const after = value(
      learn(before, { keyChanges, withdrawals: [...thief, own] }, "channel"),
    );
    expect(after.seen.withdrawals).toEqual([own]);
    // The thief writes the channel once more, and a folder says it too.
    for (const source of ["channel", "folder"] as const)
      expect(
        value(
          learn(after, { keyChanges, withdrawals: [...thief, own] }, source),
        ).seen.withdrawals,
      ).toEqual([own]);
  });

  test("a line of a later form names a way that works on an installed machine", () => {
    const later = withdrawal([release(3)], main).replace(
      "jig-withdrawal/v1",
      "jig-withdrawal/v2",
    );
    expect(
      reasonOf(learn(day1(), { ...none, withdrawals: [later] }, "channel")),
    ).toMatch(/has form 2.*jig uninstall --machine --yes, then the install/);
  });

  test("nothing is learnt that could not be read again", () => {
    const many = Array.from({ length: 11_000 }, (_, at) =>
      withdrawal(
        Array.from({ length: 64 }, (_, each) => release(at * 64 + each + 1)),
        main,
      ),
    );
    const reason = reasonOf(
      learn(day1(), { ...none, withdrawals: many }, "folder"),
    );
    expect(reason).toContain(
      "more key changes and withdrawals than this machine can keep",
    );
  }, 60_000);

  test("the clock of the warning: 14 days to the millisecond, and a clock that was wrong", () => {
    const DAY = 24 * 60 * 60_000;
    const known = checked(day1(), 100 * DAY);
    const warns = (at: number) => contactWarning(known, at) !== undefined;
    expect(warns(114 * DAY)).toBe(false);
    expect(warns(114 * DAY + 1)).toBe(true);
    expect(warns(99 * DAY)).toBe(false);
    expect(warns(99 * DAY - 1)).toBe(true);
    expect(contactWarning(day1(), 0)).toContain("has never read");
  });
});

/** Numbers that come again with the same seed. */
function dice(seed: number): (sides: number) => number {
  let state = seed;
  return (sides) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
    return (state >>> 8) % sides;
  };
}

test("random histories: what counts is what a second account of the rules says", () => {
  const keys = Array.from({ length: 12 }, makeKeys);
  const counted = { followed: 0, refused: 0, installable: 0, withdrawn: 0 };
  for (let seed = 1; seed <= 150; seed++) {
    const roll = dice(seed);
    const any = <T>(from: readonly T[]): T => from[roll(from.length)] as T;
    // The second account: who holds which place, and what the last change named.
    let now = { main: keys[0] as Keys, spare: keys[1] as Keys };
    let named: readonly NamedRelease[] = [];
    const used = new Set([now.main.id, now.spare.id]);
    const mains = new Set([now.main.id]);
    const lines: string[] = [];
    for (let step = 0; step < 4; step++) {
      const isRight = roll(4) > 0;
      const signer = isRight ? now.spare : any(keys);
      const number = roll(8) === 0 ? roll(4) + 1 : lines.length + 1;
      const fresh = keys.filter(({ id }) => !used.has(id));
      const to = {
        main: any(isRight ? fresh : keys),
        spare: any(isRight ? fresh : keys),
      };
      const ends = roll(8) === 0 ? any(keys) : now.main;
      const counts = [release(roll(4) + 1, any(["a", "b"]))];
      const line = keyChange(number, ends, to, signer, counts);
      const isFollowed =
        signer.id === now.spare.id &&
        number === lines.length + 1 &&
        ends.id === now.main.id &&
        to.main.id !== to.spare.id &&
        !used.has(to.main.id) &&
        !used.has(to.spare.id);
      const got = trustFrom(
        { mainKey: (keys[0] as Keys).text, spareKey: (keys[1] as Keys).text },
        [...lines, line],
      );
      expect({ seed, step, ok: got.ok }).toEqual({
        seed,
        step,
        ok: isFollowed,
      });
      counted[isFollowed ? "followed" : "refused"]++;
      if (!isFollowed) continue;
      lines.push(line);
      now = to;
      named = counts;
      used.add(to.main.id).add(to.spare.id);
      mains.add(to.main.id);
    }
    const trust = value(
      trustFrom(
        { mainKey: (keys[0] as Keys).text, spareKey: (keys[1] as Keys).text },
        lines,
      ),
    );
    for (let each = 0; each < 12; each++) {
      const by = any(keys);
      const list = release(roll(4) + 1, any(["a", "b"]));
      const counts =
        by.id === now.main.id ||
        // No spare ever signed a release, also not one that was replaced.
        (mains.has(by.id) &&
          named.some(
            (one) =>
              one.sequence === list.sequence && one.digest === list.digest,
          ));
      expect({
        seed,
        each,
        ok: signerOf(trust, { ...list, keyId: by.id }).ok,
      }).toEqual({ seed, each, ok: counts });
      const noticeBy = any(keys);
      const gone = release(roll(4) + 1, any(["a", "b"]));
      const read = withdrawalsIn(trust, [withdrawal([gone], noticeBy)]);
      expect(read.ok).toBe(used.has(noticeBy.id));
      if (!read.ok) continue;
      const isWithdrawn =
        gone.sequence === list.sequence &&
        [now.main.id, now.spare.id].includes(noticeBy.id);
      expect(withdrawnProblem(trust, read.value, list) !== undefined).toBe(
        isWithdrawn,
      );
      if (counts) counted.installable++;
      if (isWithdrawn) counted.withdrawn++;
    }
  }
  // Each side of each rule came up often enough to say something.
  for (const count of Object.values(counted)) expect(count).toBeGreaterThan(50);
});

test("an installed release counts by the same rules", () => {
  const known = value(
    learn(
      value(firstDay(FIRST, "stable")),
      {
        keyChanges: [keyChange(1, main, next, spare, [release(2)])],
        withdrawals: [],
      },
      "channel",
    ),
  );
  const at = (sequence: number, by: Keys) =>
    countsProblem(known, { ...release(sequence), keyId: by.id })?.reason ??
    "counts";
  expect(at(2, main)).toBe("counts");
  expect(at(3, main)).toContain("withdrawn key");
  expect(at(3, next.main)).toBe("counts");
});

test("the two forms cannot be taken for each other", () => {
  expect(KEY_CHANGE.family).not.toBe(WITHDRAWAL.family);
  const body = { date: "2027-02-01", releases: [release(1)], reason: "x" };
  const trust = value(follow());
  expect(withdrawalsIn(trust, [signLine(WITHDRAWAL, body, main)]).ok).toBe(
    true,
  );
  expect(withdrawalsIn(trust, [signLine(KEY_CHANGE, body, main)]).ok).toBe(
    false,
  );
});

test("a release number is any number that a signed list may have", () => {
  const read = (written: string) => {
    const parsed = releaseNumber.parse(written);
    return parsed.success ? parsed.value : undefined;
  };
  for (const most of [1, 999_999_999_999_999, Number.MAX_SAFE_INTEGER])
    expect(read(String(most))).toBe(most);
  for (const none of ["0", "-1", "01", "1.5", "1e3", "9007199254740992", ""])
    expect(read(none)).toBeUndefined();
});
