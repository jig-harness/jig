import { expect, test } from "bun:test";
import { FAILURE_CODES, failureFields } from "../failure-fields.ts";

test("every pause cause logs only its code and the partition and entry it concerns", () => {
  const secret = "postgres://hub_writer:hunter2@db.internal/jig";
  for (const code of FAILURE_CODES)
    expect(failureFields(code, { partition: "work", seq: 7 })).toEqual({
      code,
      partition: "work",
      seq: 7,
    });
  // A partition whose name embeds identifiers logs its kind only.
  expect(
    failureFields("history-gap", { partition: 'repo:["org","repo"]' }),
  ).toEqual({ code: "history-gap", partition: "repo" });
  expect(failureFields("history-gap", { partition: "odd name" })).toEqual({
    code: "history-gap",
    partition: "other",
  });
  // An error object, such as a storage or driver failure, logs a code only.
  const driver = Object.assign(new Error(`connect failed: ${secret}`), {
    code: "ERR_POSTGRES_CONNECTION_CLOSED",
  });
  const corrupt = new Error(`corrupt row: ${secret}`);
  const known = Object.assign(new Error(secret), { code: "stale-fence" });
  expect(failureFields(driver)).toEqual({ code: "storage-error" });
  expect(failureFields(corrupt)).toEqual({ code: "storage-error" });
  expect(failureFields(known)).toEqual({ code: "stale-fence" });
  // Free text and unknown shapes never pass through.
  expect(failureFields(secret)).toEqual({ code: "unknown" });
  expect(failureFields({ message: secret })).toEqual({ code: "unknown" });
  expect(
    JSON.stringify([driver, corrupt, secret].map((e) => failureFields(e))),
  ).not.toContain("hunter2");
});
