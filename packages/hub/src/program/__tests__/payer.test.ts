import { expect, test } from "bun:test";
import type { LogInput } from "../../core/log-record.ts";
import { readPayer, warnOfUnknownPayers } from "../payer.ts";

const beta = { name: "beta", accounts: ["Birch"] };
const payer = { name: "acme", accounts: ["Cedar", "Oak"], standIns: [beta] };

test("a Hub without the setting asks nobody who pays", () => {
  expect(readPayer(undefined)).toBeUndefined();
});

test("the payer's accounts and those of its stand-ins may pay", () => {
  expect(readPayer(payer)).toEqual({
    own: new Set(["Cedar", "Oak"]),
    standIns: new Set(["Birch"]),
  });
  const { standIns: _, ...alone } = payer;
  expect(readPayer(alone)).toEqual({
    own: new Set(["Cedar", "Oak"]),
    standIns: new Set(),
  });
});

test("a setting that leaves open who pays is refused", () => {
  for (const wrong of [
    null,
    [],
    "acme",
    {},
    { name: "acme" },
    { ...payer, extra: 1 },
    { ...payer, name: "" },
    { ...payer, name: "two words" },
    { ...payer, accounts: [] },
    { ...payer, accounts: "Cedar" },
    { ...payer, accounts: [""] },
    { ...payer, accounts: ["Cedar", "Cedar"] },
    { ...payer, standIns: null },
    { ...payer, standIns: [] },
    { ...payer, standIns: ["beta"] },
    { ...payer, standIns: [beta, beta] },
    { ...payer, standIns: [{ ...beta, name: "acme" }] },
    { ...payer, standIns: [{ ...beta, accounts: ["Cedar"] }] },
    { ...payer, standIns: [{ ...beta, standIns: [beta] }] },
  ])
    expect(() => readPayer(wrong)).toThrow();
});

test("the start names a listed account that no machine reports", () => {
  const warned = (...names: string[]) => {
    const logged: LogInput[] = [];
    const accounts = names.map((name) => ({ name }));
    const accountReports = () => [{ accounts }] as never;
    warnOfUnknownPayers(readPayer(payer), { accountReports }, 1, (input) =>
      logged.push(input),
    );
    return logged;
  };
  expect(warned("Cedar", "oak", "Birch")).toEqual([
    {
      level: "warn",
      event: "hub.payer-account-unknown",
      fields: { account: "Oak", entry: 2 },
    },
  ]);
  expect(warned("Cedar", "Oak", "Birch", "Maple")).toEqual([]);
  // Before any machine told of an account, nothing is known to be wrong.
  expect(warned()).toEqual([]);
});
