import { expect, test } from "bun:test";
import { hostname } from "node:os";
import { settleJoinLabel } from "./cli.ts";

test("join label suggests hostname when omitted and passes blank through for Hub naming", () => {
  const host = hostname().trim();
  const expectedDefault = host && host.length <= 128 ? host : " ";
  expect(settleJoinLabel(undefined)).toBe(expectedDefault);
  expect(settleJoinLabel("")).toBe(" ");
  expect(settleJoinLabel("   ")).toBe(" ");
  expect(settleJoinLabel("builders-#")).toBe("builders-#");
  expect(settleJoinLabel("  Workshop  ")).toBe("Workshop");
  expect(() => settleJoinLabel("x".repeat(129))).toThrow();
});
